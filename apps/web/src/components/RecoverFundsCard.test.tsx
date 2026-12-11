import { HostTxError, StubHostAdapter } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RecoverFundsCard } from "./RecoverFundsCard";

/**
 * The stranded-funds sweep from the outside. The direction invariant and the
 * no-resend rule are proven in core's orphanSweep.test.ts; these tests pin
 * the UI half: the card exists ONLY for a duplicate wallet holding USDC, the
 * sweep goes through the one host adapter FROM the orphan, and a
 * possibly-broadcast failure never grows a retry button.
 */

const ACTIVE = "0x00000000000000000000000000000000000000aa" as const;
const ORPHAN = "0x00000000000000000000000000000000000000bb" as const;

/* ---- lib/chain is module state, mocked with a hoisted holder ---- */

const chainMock = vi.hoisted(() => ({
  balances: new Map<string, bigint>(),
  readContract: vi.fn(),
}));

vi.mock("../lib/chain", () => ({
  publicClient: {
    readContract: (args: {
      functionName: string;
      args?: readonly unknown[];
    }) => {
      chainMock.readContract(args);
      const owner = String(args.args?.[0] ?? "").toLowerCase();
      return Promise.resolve(chainMock.balances.get(owner) ?? 0n);
    },
    getChainId: () => Promise.resolve(31337),
    getCode: () => Promise.resolve("0x"),
  },
  gatewayAddress: "0x1111111111111111111111111111111111111111",
  usdcAddress: "0x2222222222222222222222222222222222222222",
  chainConfigured: true,
  ZERO_ADDRESS: "0x0000000000000000000000000000000000000000",
  explorerTxUrl: (hash: string) => `https://scan.test/tx/${hash}`,
}));

/* ---- auth: the duplicate-wallet account, unless a test narrows it ---- */

const authMock = vi.hoisted(() => ({
  walletAddress: "0x00000000000000000000000000000000000000aa" as
    | `0x${string}`
    | null,
  embeddedWallets: [] as {
    address: `0x${string}`;
    walletIndex: number | null;
    connected: boolean;
  }[],
  host: null as unknown,
}));

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    ready: true,
    did: "did:privy:me",
    isAuthenticated: true,
    walletAddress: authMock.walletAddress,
    embeddedWallets: authMock.embeddedWallets,
    login: () => Promise.resolve(),
    logout: () => Promise.resolve(),
    host: authMock.host,
  }),
}));

function stubRewards(rows: unknown[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const path = new URL(url).pathname;
      return Promise.resolve({
        ok: path === "/users/self/rewards",
        status: path === "/users/self/rewards" ? 200 : 404,
        json: () =>
          Promise.resolve(
            path === "/users/self/rewards" ? rows : { error: "no stub" },
          ),
        text: () => Promise.resolve(""),
      });
    }),
  );
}

function reward(walletAddress: string) {
  return {
    league_id: "l1",
    user_id: "did:privy:me",
    wallet_address: walletAddress,
    amount_bps: 5000,
    amount_usdt: "1000000",
    amount_usdt_decimal: "1.00",
    claimed: true,
    claimed_at: "2026-08-01T12:00:00Z",
    claimed_tx_hash: "0xabc",
  };
}

function renderCard() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RecoverFundsCard />
    </QueryClientProvider>,
  );
}

function twoWalletAccount(): StubHostAdapter {
  const host = new StubHostAdapter({
    did: "did:privy:me",
    authToken: "token",
    walletAddress: ACTIVE,
    chainId: 31337,
  });
  authMock.walletAddress = ACTIVE;
  authMock.embeddedWallets = [
    { address: ACTIVE, walletIndex: 0, connected: true },
    { address: ORPHAN, walletIndex: 1, connected: false },
  ];
  authMock.host = host;
  return host;
}

beforeEach(() => {
  chainMock.balances.clear();
  chainMock.readContract.mockClear();
  stubRewards([]);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("RecoverFundsCard — when it exists at all", () => {
  it("renders nothing for a single-wallet account, without a single chain read", async () => {
    const host = new StubHostAdapter({
      did: "did:privy:me",
      authToken: "token",
      walletAddress: ACTIVE,
      chainId: 31337,
    });
    authMock.walletAddress = ACTIVE;
    authMock.embeddedWallets = [
      { address: ACTIVE, walletIndex: 0, connected: true },
    ];
    authMock.host = host;

    const { container } = renderCard();

    await waitFor(() => expect(container.innerHTML).toBe(""));
    expect(chainMock.readContract).not.toHaveBeenCalled();
  });

  it("renders nothing while the duplicate wallet holds no USDC", async () => {
    twoWalletAccount();
    chainMock.balances.set(ORPHAN.toLowerCase(), 0n);

    const { container } = renderCard();

    // The scan runs (a duplicate exists) but finds nothing to recover.
    await waitFor(() => expect(chainMock.readContract).toHaveBeenCalled());
    expect(container.innerHTML).toBe("");
  });

  it("renders nothing when the backend credited prizes to the OTHER wallet (anchor veto)", async () => {
    twoWalletAccount();
    chainMock.balances.set(ORPHAN.toLowerCase(), 3_500_000n);
    stubRewards([reward(ORPHAN)]);

    const { container } = renderCard();

    // Once the anchor arrives, the veto empties the card: an account whose prizes
    // live on a different wallet than it plays from is a state the sweep cannot
    // resolve safely in either direction (see core's orphanSweep header). The
    // scan may have started in the pre-anchor window, but the sweep itself is
    // additionally gated on `destination` at click time, which the veto nulls.
    await waitFor(() => expect(container.innerHTML).toBe(""));
    expect(screen.queryByRole("button", { name: "Recover funds" })).toBeNull();
  });
});

describe("RecoverFundsCard — the sweep", () => {
  it("names the amount, the orphan, and the destination", async () => {
    twoWalletAccount();
    chainMock.balances.set(ORPHAN.toLowerCase(), 3_500_000n);

    renderCard();

    expect(await screen.findByText("3.50 USDC")).toBeTruthy();
    expect(screen.getByText(/0x0000…00bb/)).toBeTruthy(); // source
    // The destination in full: the sweep signs with no Privy prompt.
    expect(screen.getByText(ACTIVE)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Recover funds" })).toBeTruthy();
  });

  it("sweeps FROM the orphan INTO the active wallet through the host adapter", async () => {
    const host = twoWalletAccount();
    chainMock.balances.set(ORPHAN.toLowerCase(), 3_500_000n);

    renderCard();
    fireEvent.click(
      await screen.findByRole("button", { name: "Recover funds" }),
    );

    await waitFor(() => expect(host.sentTransactions).toHaveLength(1));
    const tx = host.sentTransactions[0];
    // Signed by the STRANDED wallet — that Privy signs for it is exactly
    // what makes recovery possible.
    expect(tx?.from).toBe(ORPHAN);
    // The transfer's calldata carries the destination; the confirmation
    // names it in words for the user.
    expect(tx?.intent?.title).toBe("Recover 3.50 USDC");
    expect(tx?.intent?.description).toContain(ACTIVE);
    // And the receipt is shown, linked to the explorer.
    expect(await screen.findByText("Recovered")).toBeTruthy();
    expect(screen.getByRole("link", { name: "View transaction" })).toBeTruthy();
  });

  it("offers a retry for a wallet rejection, and NEVER after a possible broadcast (PR #23)", async () => {
    const host = twoWalletAccount();
    chainMock.balances.set(ORPHAN.toLowerCase(), 3_500_000n);
    host.nextTxError = new HostTxError("rejected", "user said no");

    renderCard();
    fireEvent.click(
      await screen.findByRole("button", { name: "Recover funds" }),
    );

    expect(
      await screen.findByText("The recovery didn't go through"),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();

    // Now the failure that MAY have been broadcast: balance still full on
    // the verify re-read, so no resend may ever be offered.
    host.nextTxError = new HostTxError("timeout", "wallet timed out");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(
      await screen.findByText("Don't resend — check back shortly"),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(host.sentTransactions).toHaveLength(0);
  });
});
