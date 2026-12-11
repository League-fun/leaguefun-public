import {
  HostTxError,
  type Referee,
  type ReferralStatus,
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authSession, FARCASTER_ACCOUNT } from "../test/authSession";
import { ReferralPage } from "./ReferralPage";

/**
 * Referral behavior: the PRO and influencer gate on personal data, the code and
 * share link, the tier ladder, the friends list, and the on-chain claim of
 * accrued fees, under the same retry contract as the rewards claim.
 */

const WALLET = "0x00000000000000000000000000000000000000aa" as const;
const ME = "did:privy:me";

const chainMock = vi.hoisted(() => ({
  claimable: 0n as bigint,
  byAddress: new Map<string, bigint>(),
  readError: false,
  referrers: [] as string[],
}));

vi.mock("../lib/chain", () => ({
  publicClient: {
    // The claim preflight also probes `paused()`. Answer it, or the boolean
    // cast sees a truthy bigint.
    readContract: (args: {
      functionName: string;
      args?: readonly unknown[];
    }) => {
      if (args.functionName === "paymentToken")
        return Promise.resolve("0x2222222222222222222222222222222222222222");
      if (args.functionName === "proPrice") return Promise.resolve(10_000_000n);
      if (args.functionName !== "paused" && args.args?.[0] !== undefined) {
        chainMock.referrers.push(String(args.args[0]));
      }
      if (args.functionName !== "paused" && chainMock.readError) {
        return Promise.reject(new Error("RPC unavailable"));
      }
      return Promise.resolve(
        args.functionName === "paused"
          ? false
          : (chainMock.byAddress.get(
              String(args.args?.[0] ?? "").toLowerCase(),
            ) ?? chainMock.claimable),
      );
    },
    getChainId: () => Promise.resolve(31337),
    getCode: () => Promise.resolve("0x"),
  },
  gatewayAddress: "0x1111111111111111111111111111111111111111",
  usdcAddress: "0x2222222222222222222222222222222222222222",
  chainConfigured: true,
  ZERO_ADDRESS: "0x0000000000000000000000000000000000000000",
  explorerAddressUrl: () => null,
  explorerTxUrl: (hash: string) => `https://scan.test/tx/${hash}`,
}));

vi.mock("../host/AuthProvider", async () => ({
  useAuth: (await import("../test/authSession")).useAuth,
}));

function user(overrides: Partial<User> = {}): User {
  return {
    privy_user_id: ME,
    username: "player_one",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    claimed_badge: "pro",
    claimed_at: "2026-06-01T00:00:00Z",
    pfp_index: 2,
    status: null,
    x_handle: null,
    rank_change: null,
    onboarded_at: null,
    total_volume: 0,
    xp: 100,
    global_rank: 5,
    leagues_won: 2,
    leagues_lost: 0,
    win_rate: 1,
    wallet_address: WALLET,
    ...overrides,
  };
}

function status(overrides: Partial<ReferralStatus> = {}): ReferralStatus {
  return {
    referral_code: "FRIEND01",
    is_influencer: false,
    referees_count: 12,
    pending_amount: "5000000",
    pending_amount_decimal: "5.00",
    claimed_amount: "20000000",
    claimed_amount_decimal: "20.00",
    current_split_bps: 3500,
    last_claim_tx_hash: "0xoldclaim",
    last_claim_at: "2026-07-01T00:00:00Z",
    ...overrides,
  };
}

function referee(overrides: Partial<Referee> = {}): Referee {
  return {
    privy_user_id: "did:privy:friend",
    username: "good_friend",
    pfp_index: 1,
    created_at: "2026-07-15T00:00:00Z",
    xp: 100,
    leagues_played: 3,
    total_volume: 1000,
    ...overrides,
  };
}

function stubApi(routes: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const path = new URL(url).pathname;
      const body = routes[path];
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

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <MemoryRouter>
          <ReferralPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

function signIn(): StubHostAdapter {
  const host = new StubHostAdapter({
    did: ME,
    authToken: "token",
    walletAddress: WALLET,
    chainId: 31337,
  });
  authSession.isAuthenticated = true;
  authSession.walletAddress = WALLET;
  authSession.embeddedWallets = [
    { address: WALLET, walletIndex: 0, connected: true },
  ];
  authSession.host = host;
  return host;
}

beforeEach(() => {
  authSession.reset({ isAuthenticated: false });
  chainMock.claimable = 0n;
  chainMock.byAddress.clear();
  chainMock.readError = false;
  chainMock.referrers = [];
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ReferralPage — how it works", () => {
  it("heads the page with INVITE FRIENDS and the three production steps", () => {
    // The h1 stands alone: no subtitle paragraph.
    stubApi({});
    renderPage();

    expect(
      screen.getByRole("heading", { level: 1, name: "Invite friends" }),
    ).toBeTruthy();
    expect(screen.getByText(/1. Share your link/i)).toBeTruthy();
    expect(screen.getByText(/2. They join\.\.\./i)).toBeTruthy();
    expect(screen.getByText(/3. \.\.\.You earn fees!/i)).toBeTruthy();
    expect(
      screen.getByText(/with friends, followers, or community/),
    ).toBeTruthy();
    expect(
      screen.getByText(/When users sign up with your code and join leagues/),
    ).toBeTruthy();
    // With no status loaded, a zero count clamps to the base rung and prints
    // one percentage rather than a range.
    expect(
      screen.getByText(/Get 30% of the 5% platform fee on every/),
    ).toBeTruthy();
  });

  it("opens a fee tier breakdown from step 3's info button", async () => {
    stubApi({});
    renderPage();

    fireEvent.click(
      await screen.findByRole("button", { name: "Fee tier details" }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: "Fee tier details",
    });
    // The same REFERRAL_TIERS list the "Fee tiers" card renders, so the popup
    // cannot drift from it.
    expect(dialog.textContent).toMatch(/invited/);
    expect(dialog.textContent).toMatch(/%/);
  });
});

describe("ReferralPage — gating", () => {
  it("pitches and prompts sign-in when signed out", () => {
    stubApi({});
    renderPage();
    expect(screen.getByText("Sign in to see your referral code")).toBeTruthy();
    expect(screen.getByText(/1. Share your link/i)).toBeTruthy();
  });

  it("shows one unlock card, and no dead fields, for non-PRO non-influencer users", async () => {
    signIn();
    stubApi({
      "/users/self": user({ claimed_badge: "master" }),
      "/referrals/me": status({ referral_code: null, is_influencer: false }),
    });
    renderPage();

    expect(
      await screen.findByRole("heading", {
        name: "Unlock invites with the PRO badge",
      }),
    ).toBeTruthy();
    expect(screen.getByText(/A PRO badge you buy is permanent/)).toBeTruthy();
    // Every player has a free invite code, so the gate points to it.
    expect(
      screen
        .getByRole("link", { name: "Find it in the Reward Hub" })
        .getAttribute("href"),
    ).toBe("/reward-hub");

    // A viewer without the badge gets no code or link inputs and no Copy or
    // Share buttons. The three step cards still explain the offer.
    expect(screen.queryAllByRole("textbox")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
    expect(screen.getByText(/1. Share your link/i)).toBeTruthy();
  });

  it("never prints a real referral code behind the gate, even for a demoted ex-PRO", async () => {
    // `users.referral_code` is minted on the first PRO claim and never cleared
    // on demotion, so a gated caller can hold a real code. The gate decides
    // what renders, not whether the API returned one.
    signIn();
    stubApi({
      "/users/self": user({ claimed_badge: "master" }),
      "/referrals/me": status({
        referral_code: "FRIEND01",
        is_influencer: false,
      }),
    });
    renderPage();

    await screen.findByRole("heading", {
      name: "Unlock invites with the PRO badge",
    });
    expect(screen.queryByDisplayValue("FRIEND01")).toBeNull();
    expect(screen.queryByDisplayValue(/\/join\?ref=FRIEND01$/)).toBeNull();
    expect(document.body.textContent).not.toContain("FRIEND01");
  });

  it("sells PRO from the unlock card, priced from the contract", async () => {
    // BuyProModal.test.tsx covers the purchase sequence. This pins the
    // surface, including that the price sits one click in.
    signIn();
    stubApi({
      "/users/self": user({ claimed_badge: "master" }),
      "/referrals/me": status({ referral_code: null, is_influencer: false }),
      "/pro/price": {
        price: "10000000",
        price_decimal: "10.00",
        token_decimals: 6,
      },
    });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Become PRO" }));

    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.getByText("One-time price")).toBeTruthy();
    expect(await screen.findByText("10.00 USDC")).toBeTruthy();
    // The free path stays visible: PRO is also earned with a streak.
    expect(
      screen.getByText(/earn PRO free with a 16-wave streak/i),
    ).toBeTruthy();
  });

  it("offers a short PRO purchase the card inside the dialog", async () => {
    signIn();
    stubApi({
      "/users/self": user({ claimed_badge: "master" }),
      "/referrals/me": status({ referral_code: null, is_influencer: false }),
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

    fireEvent.click(await screen.findByRole("button", { name: "Become PRO" }));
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

  it("admits an influencer without a PRO badge", async () => {
    signIn();
    stubApi({
      "/users/self": user({ claimed_badge: null }),
      "/referrals/me": status({ is_influencer: true }),
      "/referrals/me/referees": [],
    });
    renderPage();

    expect(await screen.findByDisplayValue("FRIEND01")).toBeTruthy();
  });
});

describe("ReferralPage — the dashboard", () => {
  it("keeps a friend's leagues and XP in the subtitle, under the name", async () => {
    /**
     * WHERE the figures live, which is what gave the username its width
     * back: beside a three-column trailing block the name measured 0px at
     * 320px. `referee-row.spec.ts` measures that width in a browser, but on
     * a RECONSTRUCTED row — so this is the half that watches the page. Move
     * the figures back into `trailing` and this fails; jsdom has no layout,
     * so it can only ask where they are, never how wide the name came out.
     */
    signIn();
    stubApi({
      "/users/self": user(),
      "/referrals/me": status(),
      "/referrals/me/referees": [referee()],
    });
    renderPage();

    const name = await screen.findByText("good_friend");
    // The row's CONTENT COLUMN: the title and its subtitle, and nothing
    // else. `ListRow` keeps `trailing` outside it.
    const content = name.closest("[data-slot='list-row-title']")?.parentElement;
    expect(content, "the name is a ListRow title").toBeTruthy();

    // That boundary is what gives the assertion below its teeth, so it is
    // asserted rather than assumed: the volume lives in `trailing`, so if
    // the content column could see it, this test would pass with the
    // figures back where they crushed the name.
    expect(content?.textContent).not.toContain("10.00 USDC");

    expect(content?.textContent).toContain("3 leagues · 100.00 XP");
  });

  it("shows code, link, earnings, current tier, and the ladder row you're on", async () => {
    signIn();
    stubApi({
      "/users/self": user(),
      "/referrals/me": status(),
      "/referrals/me/referees": [referee()],
    });
    renderPage();

    expect(await screen.findByDisplayValue("FRIEND01")).toBeTruthy();
    // Share link is built from the origin + normalized code.
    expect(screen.getByDisplayValue(/\/join\?ref=FRIEND01$/)).toBeTruthy();
    // The current cut comes from the API's bps, not from client tier math.
    expect(screen.getAllByText("35%").length).toBeGreaterThanOrEqual(2);
    // The ladder highlights the row the referee count sits in.
    expect(screen.getByText(/10–19 invited · you are here/)).toBeTruthy();
    expect(screen.getByText("20.00 USDC")).toBeTruthy();
    // The friends list resolves from its own query.
    expect(await screen.findByText("good_friend")).toBeTruthy();
    expect(screen.getByText(/Invited Jul 15, 2026/)).toBeTruthy();
    // Total volume also pins the cents to atomic conversion: 1000 cents is
    // 10.00 USDC.
    expect(screen.getByText("3")).toBeTruthy();
    expect(screen.getByText("100.00 XP")).toBeTruthy();
    expect(screen.getAllByText("10.00 USDC").length).toBeGreaterThanOrEqual(1);
    // Last claim receipt links out.
    expect(
      screen.getAllByRole("link", { name: "tx" })[0]?.getAttribute("href"),
    ).toBe("https://scan.test/tx/0xoldclaim");
  });

  it("filters the friends list by search", async () => {
    signIn();
    stubApi({
      "/users/self": user(),
      "/referrals/me": status(),
      "/referrals/me/referees": [
        referee(),
        referee({ privy_user_id: "did:privy:f2", username: "other_person" }),
      ],
    });
    renderPage();

    await screen.findByText("good_friend");
    fireEvent.change(screen.getByPlaceholderText("Search by username"), {
      target: { value: "good" },
    });
    expect(screen.getByText("good_friend")).toBeTruthy();
    expect(screen.queryByText("other_person")).toBeNull();
  });
});

describe("ReferralPage — on-chain claim", () => {
  it("shows the Solana row as available soon only on a box with no Solana chain", async () => {
    signIn();
    stubApi({
      "/users/self": user(),
      "/referrals/me": status(),
      "/referrals/me/referees": [],
      "/chains": [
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
      ],
    });
    renderPage();

    expect(await screen.findByText("Referral earnings on Solana")).toBeTruthy();
  });

  it("shows no Solana row while the chains are unknown", async () => {
    signIn();
    stubApi({
      "/users/self": user(),
      "/referrals/me": status(),
      "/referrals/me/referees": [],
    });
    renderPage();

    await screen.findByText("Your rewards");
    expect(screen.queryByText("Referral earnings on Solana")).toBeNull();
  });

  it("hides Solana referral cards in a mini app host", async () => {
    signIn();
    authSession.host = new StubHostAdapter({
      kind: "farcaster",
      did: ME,
      authToken: "token",
      walletAddress: WALLET,
      chainId: 31337,
    });
    stubApi({
      "/users/self": user(),
      "/referrals/me": status({
        chains: [
          {
            chain: "solana:devnet",
            chain_name: "Solana devnet",
            deployment_id: "solana-devnet",
            encoding: "solana",
            wallet: "SolanaWallet",
            claimable: "7000000",
            instruction: { program: "Program", accounts: [], data: "AA==" },
          },
        ],
      }),
      "/referrals/me/referees": [],
    });
    renderPage();

    await screen.findByText("Your rewards");
    expect(screen.queryByText("Solana devnet")).toBeNull();
    expect(screen.queryByText("7.00 USDC")).toBeNull();
  });

  it("says a Solana claim that may have gone out is still confirming, beside its button", async () => {
    // The card rendered no claim error, so a held wallet read as a dead
    // button (docs/DECISIONS.md, 2026-12-01).
    const host = signIn();
    host.solanaWalletAddress = "SolanaWallet";
    host.nextTxError = new HostTxError("timeout", "blockhash expired", {
      nonRetryable: true,
    });
    stubApi({
      "/users/self": user(),
      "/referrals/me": status({
        chains: [
          {
            chain: "solana:devnet",
            chain_name: "Solana devnet",
            deployment_id: "solana-devnet",
            encoding: "solana",
            wallet: "SolanaWallet",
            claimable: "7000000",
            instruction: { program: "Program", accounts: [], data: "AA==" },
          },
        ],
      }),
      "/referrals/me/referees": [],
      "/chains": [
        {
          key: "solana:devnet",
          name: "Solana devnet",
          encoding: "solana",
          deployment_id: "solana-devnet",
          explorer_tx: "",
          explorer_address: "",
          payment_token: "Mint",
          token_decimals: 6,
        },
      ],
    });
    renderPage();

    const claims = await screen.findAllByRole("button", { name: "Claim" });
    fireEvent.click(claims[claims.length - 1] as HTMLElement);

    expect(await screen.findByText(/Don't resend/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("claims referral earnings through the host adapter", async () => {
    const host = signIn();
    chainMock.claimable = 5_000_000n;
    stubApi({
      "/users/self": user(),
      "/referrals/me": status(),
      "/referrals/me/referees": [],
    });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Claim" }));

    await waitFor(() => {
      expect(host.sentTransactions).toHaveLength(1);
    });
    expect(
      await screen.findByText(/is on its way to 0x0000…00aa/),
    ).toBeTruthy();
  });

  it("keeps the PR #23 contract: no retry after a possibly-broadcast failure", async () => {
    const host = signIn();
    chainMock.claimable = 5_000_000n;
    host.nextTxError = new HostTxError("timeout", "wallet timed out");
    stubApi({
      "/users/self": user(),
      "/referrals/me": status(),
      "/referrals/me/referees": [],
    });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Claim" }));

    expect(await screen.findByText("Still confirming")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("does not offer a claim with nothing accrued", async () => {
    signIn();
    chainMock.claimable = 0n;
    stubApi({
      "/users/self": user(),
      "/referrals/me": status({ pending_amount: "0" }),
      "/referrals/me/referees": [],
    });
    renderPage();

    await waitFor(() => expect(screen.getByText("0.00 USDC")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Claim" })).toBeNull();
  });

  // The mini app join recorded a Farcaster wallet Privy never linked.
  const RECORDED = "0x73907cd7720f87e81ef94ad8c00151c72474edde";

  it("claims a Farcaster account's web fees from the wallet that holds them", async () => {
    const host = signIn();
    authSession.farcaster = FARCASTER_ACCOUNT;
    chainMock.byAddress.set(WALLET.toLowerCase(), 5_000_000n);
    chainMock.byAddress.set(RECORDED, 0n);
    stubApi({
      "/users/self": user({ wallet_address: RECORDED }),
      "/referrals/me": status(),
      "/referrals/me/referees": [],
    });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Claim" }));
    await waitFor(() => expect(host.sentTransactions).toHaveLength(1));
    expect(host.sentTransactions[0]?.from).toBe(WALLET);
  });

  it("names the mini app for fees on the recorded, unlinked Farcaster wallet", async () => {
    const host = signIn();
    authSession.farcaster = FARCASTER_ACCOUNT;
    chainMock.byAddress.set(WALLET.toLowerCase(), 0n);
    chainMock.byAddress.set(RECORDED, 3_000_000n);
    stubApi({
      "/users/self": user({ wallet_address: RECORDED }),
      "/referrals/me": status(),
      "/referrals/me/referees": [],
    });
    renderPage();

    expect(
      await screen.findByText("Claim this in the League.fun mini app."),
    ).toBeTruthy();
    expect(screen.getByText(/Claim from 0x7390…edde/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Claim" })).toBeNull();
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("names the mini app, not the extension, for a linked Farcaster wallet", async () => {
    // Farcaster verified addresses arrive as linked wallets with no browser
    // connector, so the extension copy would be a dead end.
    const host = signIn();
    authSession.farcaster = FARCASTER_ACCOUNT;
    authSession.linkedExternalWallets = [
      { address: RECORDED, connected: false },
    ];
    chainMock.byAddress.set(WALLET.toLowerCase(), 0n);
    chainMock.byAddress.set(RECORDED, 3_000_000n);
    stubApi({
      "/users/self": user({ wallet_address: RECORDED }),
      "/users/self/farcaster-wallets": { addresses: [RECORDED] },
      "/referrals/me": status(),
      "/referrals/me/referees": [],
    });
    renderPage();

    expect(
      await screen.findByText("Claim this in the League.fun mini app."),
    ).toBeTruthy();
    expect(screen.queryByText(/Unlock or reconnect/)).toBeNull();
    expect(host.sentTransactions).toHaveLength(0);
  });
});

describe("ReferralPage — linked external wallet claims", () => {
  const EXTERNAL = "0x00000000000000000000000000000000000000cc" as const;

  it("lets a MetaMask-first account claim on web after linking Farcaster", async () => {
    const host = signIn();
    authSession.walletAddress = null;
    authSession.embeddedWallets = [];
    authSession.farcaster = FARCASTER_ACCOUNT;
    authSession.linkedExternalWallets = [
      { address: EXTERNAL, connected: true },
    ];
    chainMock.byAddress.set(EXTERNAL.toLowerCase(), 7_000_000n);
    stubApi({
      "/users/self": user({ wallet_address: EXTERNAL }),
      "/referrals/me": status(),
      "/referrals/me/referees": [],
    });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Claim" }));
    await waitFor(() => expect(host.sentTransactions[0]?.from).toBe(EXTERNAL));
    expect(screen.queryByText(/mini app/)).toBeNull();
  });

  it("shows connect guidance without Retry for an empty wallet set", async () => {
    authSession.isAuthenticated = true;
    stubApi({
      "/users/self": user({ wallet_address: null }),
      "/referrals/me": status(),
      "/referrals/me/referees": [],
    });
    renderPage();

    expect(
      await screen.findByText(/Connect the wallet linked to your account/),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Retry on-chain check" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Claim" })).toBeNull();
  });

  it("shows external earnings and requires that address to reconnect", async () => {
    signIn();
    authSession.walletAddress = null;
    authSession.embeddedWallets = [];
    authSession.farcaster = FARCASTER_ACCOUNT;
    authSession.linkedExternalWallets = [
      { address: EXTERNAL, connected: false },
    ];
    chainMock.byAddress.set(EXTERNAL.toLowerCase(), 7_000_000n);
    stubApi({
      "/users/self": user({ wallet_address: EXTERNAL }),
      "/referrals/me": status(),
      "/referrals/me/referees": [],
    });
    renderPage();

    expect((await screen.findAllByText("7.00 USDC")).length).toBeGreaterThan(0);
    expect(screen.getByText(/Unlock or reconnect 0x0000…00cc/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Claim" })).toBeNull();
    expect(screen.queryByText(/mini app/)).toBeNull();
  });

  it("signs external referral earnings from that exact connected address", async () => {
    const host = signIn();
    authSession.linkedExternalWallets = [
      { address: EXTERNAL, connected: true },
    ];
    chainMock.byAddress.set(WALLET.toLowerCase(), 0n);
    chainMock.byAddress.set(EXTERNAL.toLowerCase(), 7_000_000n);
    stubApi({
      "/users/self": user(),
      "/referrals/me": status(),
      "/referrals/me/referees": [],
    });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Claim" }));
    await waitFor(() => expect(host.sentTransactions).toHaveLength(1));
    expect(host.sentTransactions[0]?.from).toBe(EXTERNAL);
  });

  it("does not display zero or offer Claim when the chain read fails", async () => {
    signIn();
    chainMock.readError = true;
    stubApi({
      "/users/self": user(),
      "/referrals/me": status({ pending_amount: "0" }),
      "/referrals/me/referees": [],
    });
    renderPage();

    expect(await screen.findByText("Unavailable")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Claim" })).toBeNull();
  });
});
