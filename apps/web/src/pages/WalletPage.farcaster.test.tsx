import type { User } from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authSession, FARCASTER_ACCOUNT } from "../test/authSession";
import { WalletPage } from "./WalletPage";

/**
 * The wallet screen for a Farcaster account on the web reads its League.fun
 * wallet, as for any account (docs/DECISIONS.md, 2026-10-12).
 */

const RECORDED = "0x73907cd7720f87e81ef94ad8c00151c72474edde";
const EMBEDDED = "0x00000000000000000000000000000000000000ee";
const SOLANA = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

const chainMock = vi.hoisted(() => ({
  owners: [] as string[],
}));

vi.mock("../lib/chain", () => ({
  publicClient: {
    readContract: (args: { functionName: string; args?: unknown[] }) => {
      chainMock.owners.push(String(args.args?.[0]));
      return Promise.resolve(20_000_000n);
    },
    getChainId: () => Promise.resolve(31337),
    getCode: () => Promise.resolve("0x"),
  },
  gatewayAddress: "0x1111111111111111111111111111111111111111",
  usdcAddress: "0x2222222222222222222222222222222222222222",
  chainConfigured: true,
  ZERO_ADDRESS: "0x0000000000000000000000000000000000000000",
  explorerTxUrl: (hash: string) => `https://scan.test/tx/${hash}`,
  explorerAddressUrl: (address: string) =>
    `https://scan.test/address/${address}`,
}));

vi.mock("../host/AuthProvider", async () => ({
  useAuth: (await import("../test/authSession")).useAuth,
}));

function self(walletAddress: string | null): User {
  return {
    privy_user_id: "did:privy:fc",
    username: "leaguedotfun",
    created_at: "2026-09-10T11:29:00Z",
    updated_at: "2026-09-10T11:29:00Z",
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
    leagues_won: 0,
    leagues_lost: 0,
    win_rate: null,
    wallet_address: walletAddress,
  };
}

function stubApi(routes: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const body = routes[new URL(url).pathname];
      return Promise.resolve({
        ok: body !== undefined,
        status: body === undefined ? 404 : 200,
        json: () => Promise.resolve(body ?? { error: "no stub" }),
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
        <MemoryRouter initialEntries={["/wallet"]}>
          <WalletPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  authSession.reset({ farcaster: FARCASTER_ACCOUNT });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  chainMock.owners = [];
});

describe("WalletPage — a Farcaster account on the web", () => {
  it("reads the League.fun wallet and offers withdraw", async () => {
    authSession.walletAddress = EMBEDDED;
    stubApi({
      "/users/self": self(RECORDED),
      "/users/self/rewards": [],
    });
    renderPage();

    expect(await screen.findByText("20.00 USDC")).toBeTruthy();
    expect(screen.getByText(EMBEDDED)).toBeTruthy();
    expect(chainMock.owners).toContain(EMBEDDED);
    expect(chainMock.owners).not.toContain(RECORDED);
    expect(screen.queryByText(/mini app/)).toBeNull();
    const withdraw = screen.getByRole("button", {
      name: "Withdraw",
    }) as HTMLButtonElement;
    expect(withdraw.disabled).toBe(false);
  });

  it("lists the Solana wallet with the Base wallet", async () => {
    authSession.walletAddress = EMBEDDED;
    authSession.solanaWalletAddress = SOLANA;
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    await screen.findByText("20.00 USDC");
    const base = document.querySelector('[data-wallet="base"]') as HTMLElement;
    const solana = document.querySelector(
      '[data-wallet="solana"]',
    ) as HTMLElement;
    expect(within(base).getByText(EMBEDDED)).toBeTruthy();
    expect(within(solana).getByText(SOLANA)).toBeTruthy();
    expect(within(solana).getByText("Solana")).toBeTruthy();
    expect(screen.queryByText("Solana: coming soon")).toBeNull();
  });

  it("offers to set up the League.fun wallet once its creation failed", async () => {
    authSession.retryWalletSetup = vi.fn();
    stubApi({
      "/users/self": self(RECORDED),
      "/users/self/rewards": [],
    });
    renderPage();

    expect(
      await screen.findByRole("button", { name: "Set up my wallet" }),
    ).toBeTruthy();
    expect(screen.queryByText(/still being set up/)).toBeNull();
    expect(chainMock.owners).not.toContain(RECORDED);
  });

  it("waits while the League.fun wallet's connector hydrates", async () => {
    authSession.embeddedWallets = [{ address: EMBEDDED, walletIndex: 0 }];
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    expect(await screen.findByText(/still being set up/)).toBeTruthy();
  });
});

describe("WalletPage — the Farcaster wallet in the mini app", () => {
  const FARCASTER_WALLET = "0x00000000000000000000000000000000000000fc";

  it("shows its USDC and opens the deposit on it", async () => {
    authSession.walletAddress = EMBEDDED;
    authSession.host = { kind: "farcaster", signTypedData: vi.fn() };
    authSession.linkedExternalWallets = [
      { address: FARCASTER_WALLET, connected: true },
    ];
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    const card = (await screen.findByText("Your Farcaster wallet")).closest(
      "[data-slot='farcaster-wallet']",
    ) as HTMLElement;
    expect(within(card).getByText("20.00 USDC")).toBeTruthy();
    expect(chainMock.owners).toContain(FARCASTER_WALLET);

    fireEvent.click(
      within(card).getByRole("button", { name: "Use it to join" }),
    );
    expect(
      await screen.findByRole("region", {
        name: "Use your Farcaster wallet balance",
      }),
    ).toBeTruthy();
    expect(screen.getByText(FARCASTER_WALLET)).toBeTruthy();
  });

  it("shows nothing on the web", async () => {
    authSession.walletAddress = EMBEDDED;
    authSession.linkedExternalWallets = [
      { address: FARCASTER_WALLET, connected: true },
    ];
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    expect(await screen.findByText(EMBEDDED)).toBeTruthy();
    expect(screen.queryByText("Your Farcaster wallet")).toBeNull();
  });
});

describe("WalletPage — the League.fun wallet could not be created", () => {
  it("offers to set it up again", async () => {
    const retry = vi.fn();
    authSession.host = { kind: "farcaster" };
    authSession.retryWalletSetup = retry;
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    fireEvent.click(
      await screen.findByRole("button", { name: "Set up my wallet" }),
    );
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
