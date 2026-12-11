import { HostTxError, type Reward, StubHostAdapter } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authSession, FARCASTER_ACCOUNT } from "../test/authSession";
import { wireBody } from "../test/leagueList";
import { RewardsPage } from "./RewardsPage";

/**
 * Rewards behavior from the outside: the history list, and — the part with
 * money in it — the on-chain claim. The claim's internal doctrine (never
 * resend after a possible broadcast) is proven in core's claim.test.ts;
 * these tests pin the UI half of the contract: the retry button only exists
 * when core says a resend is safe.
 */

const WALLET = "0x00000000000000000000000000000000000000aa" as const;

/* ---- lib/chain is module state, so it is mocked with a hoisted holder ---- */

const chainMock = vi.hoisted(() => ({
  claimable: 0n as bigint,
  /** Per-address override for multi-wallet tests; falls back to `claimable`. */
  claimableByAddress: new Map<string, bigint>(),
  paused: false,
  readError: false,
  readContract: vi.fn(),
}));

vi.mock("../lib/chain", () => ({
  publicClient: {
    // The claim preflight also probes `paused()` (pause freezes claims);
    // answer it from its own field so the boolean cast never sees a bigint.
    // getClaimable answers per address when a multi-wallet test scripted a
    // map, else the single `claimable` figure.
    readContract: (args: {
      functionName: string;
      args?: readonly unknown[];
    }) => {
      chainMock.readContract(args);
      if (args.functionName === "paused") {
        return Promise.resolve(chainMock.paused);
      }
      if (chainMock.readError)
        return Promise.reject(new Error("RPC unavailable"));
      const player = String(args.args?.[0] ?? "").toLowerCase();
      return Promise.resolve(
        chainMock.claimableByAddress.get(player) ?? chainMock.claimable,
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

/* ---- auth: signed-in with a stub host whose sends we can script ---- */

vi.mock("../host/AuthProvider", async () => ({
  useAuth: (await import("../test/authSession")).useAuth,
}));

function reward(overrides: Partial<Reward> = {}): Reward {
  return {
    league_id: "l1",
    user_id: "did:privy:me",
    wallet_address: WALLET,
    amount_bps: 5000,
    amount_usdt: "12500000",
    amount_usdt_decimal: "12.50",
    claimed: false,
    claimed_at: null,
    claimed_tx_hash: null,
    ...overrides,
  };
}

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

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <RewardsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function signIn(): StubHostAdapter {
  const host = new StubHostAdapter({
    did: "did:privy:me",
    authToken: "token",
    walletAddress: WALLET,
    chainId: 31337,
  });
  authSession.isAuthenticated = true;
  authSession.walletAddress = WALLET;
  // The common case: one embedded wallet, which IS the active one.
  authSession.embeddedWallets = [
    { address: WALLET, walletIndex: 0, connected: true },
  ];
  authSession.host = host;
  return host;
}

beforeEach(() => {
  authSession.reset({ isAuthenticated: false });
  chainMock.claimable = 0n;
  chainMock.claimableByAddress.clear();
  chainMock.paused = false;
  chainMock.readError = false;
  chainMock.readContract.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("RewardsPage — list", () => {
  it("prompts a signed-out visitor instead of showing an empty history", () => {
    stubApi({});
    renderPage();
    expect(screen.getByText("Sign in to see your rewards")).toBeTruthy();
  });

  it("links each row to the league it paid out", async () => {
    signIn();
    stubApi({
      "/users/self/rewards": [reward(), reward({ league_id: "l2" })],
      "/leagues": [
        { id: "l1", name: "Degen Summer" },
        { id: "l2", name: "Moon League" },
      ],
    });
    renderPage();

    const link = await screen.findByRole("link", { name: "Degen Summer" });
    expect(link.getAttribute("href")).toBe("/leagues/l1");
    expect(
      screen.getByRole("link", { name: "Moon League" }).getAttribute("href"),
    ).toBe("/leagues/l2");
  });

  it("still links a row whose league has not loaded yet, distinguishably", async () => {
    // `/leagues` is a separate request from `/users/self/rewards`, so a row can
    // render before its name is known. The link keys off `league_id`, which
    // the reward row carries itself, so it works anyway.
    //
    // Two such rows both READ "League", so the accessible name carries the id
    // — otherwise a screen reader announces two identical links and there is
    // no way to tell which league you are about to open.
    signIn();
    stubApi({
      "/users/self/rewards": [reward(), reward({ league_id: "l2" })],
      "/leagues": [],
    });
    renderPage();

    const first = await screen.findByRole("link", { name: "League l1" });
    expect(first.getAttribute("href")).toBe("/leagues/l1");
    expect(
      screen.getByRole("link", { name: "League l2" }).getAttribute("href"),
    ).toBe("/leagues/l2");
    // Both still SHOW the plain fallback word.
    expect(screen.getAllByText("League")).toHaveLength(2);
  });

  it("keeps the league link and the Tx link as siblings, never nested", async () => {
    // The whole reason the NAME is the link and not the row: `ListRow` renders
    // itself as an `<a>` when given `href`, and the trailing cell already holds
    // the explorer anchor. An anchor inside an anchor is invalid HTML and
    // browsers resolve it by dropping one — so this pins the shape rather than
    // trusting a comment to survive the next edit.
    signIn();
    stubApi({
      "/users/self/rewards": [
        reward({ claimed: true, claimed_tx_hash: "0xabc123" }),
      ],
      "/leagues": [{ id: "l1", name: "Degen Summer" }],
    });
    renderPage();

    const leagueLink = await screen.findByRole("link", {
      name: "Degen Summer",
    });
    const txLink = screen.getByRole("link", { name: "Tx" });

    expect(leagueLink.contains(txLink)).toBe(false);
    expect(txLink.contains(leagueLink)).toBe(false);
    expect(leagueLink.querySelector("a")).toBeNull();
  });

  it("renders history rows with league names and claimed receipts", async () => {
    signIn();
    stubApi({
      "/users/self/rewards": [
        reward(),
        reward({
          league_id: "l2",
          amount_usdt: "3000000",
          claimed: true,
          claimed_at: "2026-08-01T12:00:00Z",
          claimed_tx_hash: "0xabc123",
        }),
      ],
      "/leagues": [
        { id: "l1", name: "Degen Summer" },
        { id: "l2", name: "Moon League" },
      ],
    });
    renderPage();

    expect(await screen.findByText("12.50 USDC")).toBeTruthy();
    // The name and the claimed date are separate nodes now — the name is a
    // link to the league, the date is the text beside it.
    expect(screen.getByRole("link", { name: "Moon League" })).toBeTruthy();
    expect(screen.getByText(/· claimed/)).toBeTruthy();
    // The claimed row links its receipt to the explorer.
    const tx = screen.getByRole("link", { name: "Tx" });
    expect(tx.getAttribute("href")).toBe("https://scan.test/tx/0xabc123");
  });

  it("shows an empty state when there is nothing to show", async () => {
    signIn();
    stubApi({ "/users/self/rewards": [], "/leagues": [] });
    renderPage();
    expect(await screen.findByText("No rewards yet")).toBeTruthy();
  });
});

describe("RewardsPage — on-chain claim", () => {
  it("claims through the host adapter and shows the receipt", async () => {
    const host = signIn();
    chainMock.claimable = 12_500_000n;
    stubApi({ "/users/self/rewards": [reward()], "/leagues": [] });
    renderPage();

    // The claimable figure comes from the CONTRACT, not the API sum — it
    // appears on the claim card and again as the history row's amount.
    expect(await screen.findAllByText("12.50 USDC")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Claim all" }));

    await waitFor(() => {
      expect(host.sentTransactions).toHaveLength(1);
    });
    expect(host.sentTransactions[0]?.to).toBe(
      "0x1111111111111111111111111111111111111111",
    );
    expect(await screen.findByText("Claimed")).toBeTruthy();
    const txLink = screen.getByRole("link", { name: "View transaction" });
    expect(txLink.getAttribute("href")).toMatch(
      /^https:\/\/scan\.test\/tx\/0x/,
    );
  });

  it("explains a paused contract in words — money safe, no signature asked", async () => {
    // Pause freezes claims. The player must see
    // what that means for them, not a raw EnforcedPause revert.
    const host = signIn();
    chainMock.claimable = 12_500_000n;
    chainMock.paused = true;
    stubApi({ "/users/self/rewards": [reward()], "/leagues": [] });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Claim all" }));

    expect(await screen.findByText("Claims are paused")).toBeTruthy();
    expect(screen.getByText(/stay safe on-chain/)).toBeTruthy();
    // The preflight refused before any send — no wallet prompt happened.
    expect(host.sentTransactions).toHaveLength(0);
    // A retry is safe (nothing broadcast), so the button is offered.
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("offers a retry for a wallet rejection (provably not broadcast)", async () => {
    const host = signIn();
    chainMock.claimable = 12_500_000n;
    host.nextTxError = new HostTxError("rejected", "user said no");
    stubApi({ "/users/self/rewards": [reward()], "/leagues": [] });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Claim all" }));

    expect(
      await screen.findByText("You cancelled the transaction"),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("NEVER offers a retry after a possibly-broadcast failure (PR #23)", async () => {
    const host = signIn();
    chainMock.claimable = 12_500_000n; // stays >0 on the verify re-read
    host.nextTxError = new HostTxError("timeout", "wallet timed out");
    stubApi({ "/users/self/rewards": [reward()], "/leagues": [] });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Claim all" }));

    expect(await screen.findByText("Still confirming")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByText("Don't resend — check back shortly")).toBeTruthy();
    // And nothing was resent.
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("hides the claim card when the contract owes nothing", async () => {
    signIn();
    chainMock.claimable = 0n;
    stubApi({
      "/users/self/rewards": [
        reward({ claimed: true, claimed_at: "2026-08-01T12:00:00Z" }),
      ],
      "/leagues": [],
    });
    renderPage();

    expect(await screen.findByText("History")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Claim all" })).toBeNull();
  });

  // The mini app join recorded a Farcaster wallet Privy never linked.
  const RECORDED = "0x73907cd7720f87e81ef94ad8c00151c72474edde" as const;

  it("claims a Farcaster account's web prize from the wallet that holds it", async () => {
    const host = signIn();
    authSession.farcaster = FARCASTER_ACCOUNT;
    chainMock.claimableByAddress.set(WALLET.toLowerCase(), 12_500_000n);
    chainMock.claimableByAddress.set(RECORDED, 0n);
    stubApi({
      "/users/self": { wallet_address: RECORDED },
      "/users/self/rewards": [reward()],
      "/leagues": [],
    });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Claim all" }));
    await waitFor(() => expect(host.sentTransactions).toHaveLength(1));
    expect(host.sentTransactions[0]?.from).toBe(WALLET);
    expect(host.sentTransactions[0]?.from).not.toBe(RECORDED);
  });

  it("names the mini app for a prize on the recorded, unlinked Farcaster wallet", async () => {
    const host = signIn();
    authSession.farcaster = FARCASTER_ACCOUNT;
    chainMock.claimableByAddress.set(WALLET.toLowerCase(), 0n);
    chainMock.claimableByAddress.set(RECORDED, 7_000_000n);
    stubApi({
      "/users/self": { wallet_address: RECORDED },
      "/users/self/rewards": [reward({ wallet_address: RECORDED })],
      "/leagues": [],
    });
    renderPage();

    expect(
      await screen.findByText("Claim this in the League.fun mini app."),
    ).toBeTruthy();
    expect(screen.getByText("7.00 USDC")).toBeTruthy();
    expect(screen.getByText(/0x7390…edde/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Claim/ })).toBeNull();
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
    chainMock.claimableByAddress.set(WALLET.toLowerCase(), 0n);
    chainMock.claimableByAddress.set(RECORDED, 7_000_000n);
    stubApi({
      "/users/self": { wallet_address: RECORDED },
      "/users/self/farcaster-wallets": { addresses: [RECORDED] },
      "/users/self/rewards": [reward({ wallet_address: RECORDED })],
      "/leagues": [],
    });
    renderPage();

    expect(
      await screen.findByText("Claim this in the League.fun mini app."),
    ).toBeTruthy();
    expect(screen.getByText(/joined with in the mini app/)).toBeTruthy();
    expect(screen.queryByText(/Unlock or reconnect/)).toBeNull();
    expect(host.sentTransactions).toHaveLength(0);
  });
});

describe("RewardsPage — multi-wallet claimables (the duplicate-wallet cohort)", () => {
  // X-signup accounts carry TWO embedded wallets on one DID, and a prize
  // credited to the second one would render as "0.00 USDC" if the page read a
  // single walletAddress.
  const SECOND = "0x00000000000000000000000000000000000000bb" as const;

  function signInWithTwoWallets(): StubHostAdapter {
    const host = signIn();
    authSession.embeddedWallets = [
      { address: WALLET, walletIndex: 0, connected: true },
      { address: SECOND, walletIndex: 1, connected: false },
    ];
    return host;
  }

  it("surfaces a prize sitting on the SECOND embedded wallet, with its own claim card", async () => {
    signInWithTwoWallets();
    chainMock.claimableByAddress.set(WALLET.toLowerCase(), 0n);
    chainMock.claimableByAddress.set(SECOND.toLowerCase(), 7_000_000n);
    stubApi({ "/users/self/rewards": [], "/leagues": [] });
    renderPage();

    // The second wallet's prize is visible — the figure a single-wallet read
    // renders as 0.00.
    expect(await screen.findByText("Claimable on another wallet")).toBeTruthy();
    expect(screen.getByText("7.00 USDC")).toBeTruthy();
    expect(screen.getByText(/0x0000…00bb/)).toBeTruthy();
    // The second wallet's claim is its own, distinctly-labelled action —
    // and the ACTIVE wallet owes nothing, so its own card stays hidden.
    expect(
      screen.getByRole("button", { name: "Claim from this wallet" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Claim all" })).toBeNull();
  });

  it("claims the second wallet's prize FROM that wallet — claim() pays msg.sender", async () => {
    const host = signInWithTwoWallets();
    chainMock.claimableByAddress.set(WALLET.toLowerCase(), 0n);
    chainMock.claimableByAddress.set(SECOND.toLowerCase(), 7_000_000n);
    stubApi({ "/users/self/rewards": [], "/leagues": [] });
    renderPage();

    fireEvent.click(
      await screen.findByRole("button", { name: "Claim from this wallet" }),
    );

    await waitFor(() => expect(host.sentTransactions).toHaveLength(1));
    // Signed from the wallet that HOLDS the prize, not the active one —
    // signing from the active wallet is the NothingToClaim() revert.
    expect(host.sentTransactions[0]?.from).toBe(SECOND);
    // And the receipt tells the player where the money landed.
    expect(await screen.findByText(/Recover funds/)).toBeTruthy();
  });

  it("keeps single-wallet accounts on exactly one card and one read set", async () => {
    signIn();
    chainMock.claimable = 12_500_000n;
    stubApi({ "/users/self/rewards": [reward()], "/leagues": [] });
    renderPage();

    expect(
      await screen.findByRole("button", { name: "Claim all" }),
    ).toBeTruthy();
    expect(screen.queryByText("Claimable on another wallet")).toBeNull();
  });
});

describe("RewardsPage — linked external wallet claims", () => {
  const EXTERNAL = "0x00000000000000000000000000000000000000cc" as const;

  it("keeps one in-flight claim while the recorded wallet hydrates", async () => {
    const host = signIn();
    authSession.walletAddress = null;
    authSession.embeddedWallets = [];
    authSession.farcaster = FARCASTER_ACCOUNT;
    authSession.linkedExternalWallets = [
      { address: EXTERNAL, connected: true },
    ];
    chainMock.claimableByAddress.set(EXTERNAL.toLowerCase(), 7_000_000n);

    let resolveSelf!: (value: unknown) => void;
    const deferredSelf = new Promise<unknown>((resolve) => {
      resolveSelf = resolve;
    });
    let finishSend!: (value: { encoding: "evm"; hash: `0x${string}` }) => void;
    const deferredSend = new Promise<{
      encoding: "evm";
      hash: `0x${string}`;
    }>((resolve) => {
      finishSend = resolve;
    });
    const send = vi
      .spyOn(host, "sendTransaction")
      .mockReturnValue(deferredSend);
    stubApi({
      "/users/self": deferredSelf,
      "/users/self/rewards": [reward({ wallet_address: EXTERNAL })],
      "/leagues": [],
    });
    renderPage();

    fireEvent.click(
      await screen.findByRole("button", { name: "Claim from this wallet" }),
    );
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await act(async () => resolveSelf({ wallet_address: EXTERNAL }));

    const pending = (await screen.findByText("Claiming…")).closest("button");
    expect(pending).toHaveProperty("disabled", true);
    expect(screen.queryByRole("button", { name: "Claim all" })).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);

    await act(async () => finishSend({ encoding: "evm", hash: "0xabc" }));
    expect(await screen.findByText("Claimed")).toBeTruthy();
  });

  it("lets a MetaMask-first account claim its MetaMask prize on web after linking Farcaster", async () => {
    const host = signIn();
    authSession.farcaster = FARCASTER_ACCOUNT;
    authSession.linkedExternalWallets = [
      { address: EXTERNAL, connected: true },
    ];
    chainMock.claimableByAddress.set(EXTERNAL.toLowerCase(), 7_000_000n);
    stubApi({
      "/users/self": { wallet_address: EXTERNAL },
      "/users/self/rewards": [reward({ wallet_address: EXTERNAL })],
      "/leagues": [],
    });
    renderPage();

    fireEvent.click(
      await screen.findByRole("button", { name: "Claim from this wallet" }),
    );
    await waitFor(() => expect(host.sentTransactions[0]?.from).toBe(EXTERNAL));
    expect(screen.queryByText(/mini app/)).toBeNull();
  });

  it("offers exact-wallet reconnect after Farcaster is linked and MetaMask disconnects", async () => {
    authSession.isAuthenticated = true;
    authSession.farcaster = FARCASTER_ACCOUNT;
    authSession.linkedExternalWallets = [
      { address: EXTERNAL, connected: false },
    ];
    chainMock.claimableByAddress.set(EXTERNAL.toLowerCase(), 7_000_000n);
    stubApi({
      "/users/self": { wallet_address: EXTERNAL },
      "/users/self/rewards": [reward({ wallet_address: EXTERNAL })],
      "/leagues": [],
    });
    renderPage();

    expect(
      await screen.findByText(/Unlock or reconnect 0x0000…00cc/),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Claim all" })).toBeNull();
    expect(screen.queryByText(/mini app/)).toBeNull();
  });

  it("claims the Farcaster wallet's prize from that wallet in the mini app", async () => {
    // Under the embedded signer the Farcaster wallet is the one connected
    // brought wallet. claim() pays msg.sender, so it signs its own prize.
    signIn();
    const host = new StubHostAdapter({
      kind: "farcaster",
      walletAddress: WALLET,
      chainId: 31337,
    });
    authSession.host = host;
    authSession.linkedExternalWallets = [
      { address: EXTERNAL, connected: true },
    ];
    chainMock.claimableByAddress.set(WALLET.toLowerCase(), 0n);
    chainMock.claimableByAddress.set(EXTERNAL.toLowerCase(), 7_000_000n);
    stubApi({
      "/users/self/rewards": [reward({ wallet_address: EXTERNAL })],
      "/leagues": [],
    });
    renderPage();

    const claim = await screen.findByRole("button", {
      name: "Claim from this wallet",
    });
    expect(screen.getByText(/Your wallet pays the network fee/)).toBeTruthy();
    fireEvent.click(claim);
    await waitFor(() => expect(host.sentTransactions[0]?.from).toBe(EXTERNAL));
  });

  it("never offers a linked wallet the mini app cannot sign for", async () => {
    signIn();
    authSession.host = new StubHostAdapter({
      kind: "farcaster",
      walletAddress: WALLET,
      chainId: 31337,
    });
    authSession.linkedExternalWallets = [
      { address: EXTERNAL, connected: false },
    ];
    chainMock.claimableByAddress.set(WALLET.toLowerCase(), 0n);
    chainMock.claimableByAddress.set(EXTERNAL.toLowerCase(), 7_000_000n);
    stubApi({
      "/users/self/rewards": [reward({ wallet_address: EXTERNAL })],
      "/leagues": [],
    });
    renderPage();

    expect(
      await screen.findByText(
        "Claim this on the League.fun website, where this wallet signs.",
      ),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Claim from this wallet" }),
    ).toBeNull();
  });

  it("shows a funded linked MetaMask wallet without offering the wrong signer", async () => {
    signIn();
    authSession.linkedExternalWallets = [
      { address: EXTERNAL, connected: false },
    ];
    chainMock.claimableByAddress.set(WALLET.toLowerCase(), 0n);
    chainMock.claimableByAddress.set(EXTERNAL.toLowerCase(), 7_000_000n);
    stubApi({
      "/users/self/rewards": [reward({ wallet_address: EXTERNAL })],
      "/leagues": [],
    });
    renderPage();

    expect(await screen.findByText("7.00 USDC")).toBeTruthy();
    expect(screen.getByText(/Unlock or reconnect 0x0000…00cc/)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /Claim from this wallet/ }),
    ).toBeNull();
  });

  it("signs a linked external claim from that exact connected address", async () => {
    const host = signIn();
    authSession.linkedExternalWallets = [
      { address: EXTERNAL, connected: true },
    ];
    chainMock.claimableByAddress.set(WALLET.toLowerCase(), 0n);
    chainMock.claimableByAddress.set(EXTERNAL.toLowerCase(), 7_000_000n);
    stubApi({
      "/users/self/rewards": [reward({ wallet_address: EXTERNAL })],
      "/leagues": [],
    });
    renderPage();

    fireEvent.click(
      await screen.findByRole("button", { name: "Claim from this wallet" }),
    );
    await waitFor(() => expect(host.sentTransactions).toHaveLength(1));
    expect(host.sentTransactions[0]?.from).toBe(EXTERNAL);
    expect(host.sentTransactions[0]?.allowLinkedExternalWallet).toBe(true);
  });

  it("does not turn an RPC error and empty API history into a zero claimable", async () => {
    signIn();
    chainMock.readError = true;
    stubApi({ "/users/self/rewards": [], "/leagues": [] });
    renderPage();

    expect(
      await screen.findByText(/Couldn't check on-chain claimables/),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Claim/ })).toBeNull();
  });
});
