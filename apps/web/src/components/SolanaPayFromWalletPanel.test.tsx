import { PayFromWalletError } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetSolanaPayBlocksForTests } from "../hooks/useSolanaPayFromWallet";
import { SolanaPayFromWalletPanel } from "./SolanaPayFromWalletPanel";

const SEEKER = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const LEAGUE = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";
const CHAIN = {
  key: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
  name: "Solana Devnet",
  encoding: "solana",
  deployment_id: "solana",
  explorer_tx: "",
  explorer_address: "",
  payment_token: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  token_decimals: 6,
};

const mock = vi.hoisted(() => ({
  prepare: vi.fn(),
  send: vi.fn(),
}));

vi.mock("@leaguefun/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@leaguefun/core")>()),
  solanaUsdcBalanceQuery: () => ({
    queryKey: ["balance"],
    queryFn: () => Promise.resolve(10_000_000n),
  }),
  prepareSolanaDeposit: mock.prepare,
  sendSolanaDeposit: mock.send,
}));
vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({ host: { kind: "web" }, did: "did:privy:abc" }),
}));
vi.mock("../hooks/useChains", () => ({ useChains: () => [CHAIN] }));
vi.mock("../lib/api", () => ({ apiClient: {} }));
vi.mock("../lib/solanaRpc", () => ({ solanaRpc: {} }));

function prepared(createsAccount = false) {
  return {
    chain: CHAIN,
    from: SEEKER,
    to: LEAGUE,
    amount: 2_500_000n,
    wire: {},
    createsAccount,
    accountRent: createsAccount ? 2_039_280n : 0n,
  };
}

function renderPanel(source = SEEKER) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const panel = (from: string) => (
    <QueryClientProvider client={client}>
      <SolanaPayFromWalletPanel source={from} />
    </QueryClientProvider>
  );
  const view = render(panel(source));
  return { rerender: (from: string) => view.rerender(panel(from)) };
}

/** A reload: this tab's memory is gone, storage stays. */
function reload() {
  cleanup();
  resetSolanaPayBlocksForTests();
  renderPanel();
}

async function review(amount = "2.5") {
  await screen.findByText(/^Balance: /);
  fireEvent.change(screen.getByLabelText("Amount"), {
    target: { value: amount },
  });
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
}

beforeEach(() => {
  mock.prepare.mockReset();
  mock.send.mockReset();
  resetSolanaPayBlocksForTests();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, "locks");
});

describe("SolanaPayFromWalletPanel", () => {
  it("reviews the transfer, then opens the wallet on the approve tap", async () => {
    mock.prepare.mockResolvedValue(prepared(true));
    mock.send.mockResolvedValue({ signature: "sig" });
    renderPanel();
    await review();
    expect(mock.prepare).toHaveBeenCalledWith(expect.anything(), {
      chainKey: CHAIN.key,
      from: SEEKER,
      amount: 2_500_000n,
    });
    expect(await screen.findByText(LEAGUE)).toBeTruthy();
    expect(screen.getByText(/pays 0\.00204 SOL for it/)).toBeTruthy();
    expect(mock.send).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Approve in your wallet" }),
    );
    expect(
      await screen.findByText(/arrived in your League.fun wallet/),
    ).toBeTruthy();
    expect(mock.send).toHaveBeenCalledTimes(1);
  });

  it("refuses an amount above the balance before it asks the API", async () => {
    renderPanel();
    await review("11");
    expect(screen.getByRole("alert").textContent).toMatch(/more USDC/);
    expect(mock.prepare).not.toHaveBeenCalled();
  });

  it("keeps the reviewed transfer after a declined prompt", async () => {
    mock.prepare.mockResolvedValue(prepared());
    mock.send.mockRejectedValue(
      new PayFromWalletError("rejected", "submit", "declined"),
    );
    renderPanel();
    await review();
    fireEvent.click(
      await screen.findByRole("button", { name: "Approve in your wallet" }),
    );
    expect(await screen.findByText("You cancelled the signature")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Approve in your wallet" }),
    ).toBeTruthy();
  });

  it("offers no second payment after a send that may have left", async () => {
    mock.prepare.mockResolvedValue(prepared());
    mock.send.mockRejectedValue(
      new PayFromWalletError("unknown", "submit", "lost", { retryable: false }),
    );
    renderPanel();
    await review();
    fireEvent.click(
      await screen.findByRole("button", { name: "Approve in your wallet" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Approve in your wallet" }),
      ).toBeNull(),
    );
    expect(
      screen.getByText(/Check your League.fun wallet balance/),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Review" })).toBeNull();
  });

  it("asks for SOL when the wallet cannot pay the fee", async () => {
    mock.prepare.mockRejectedValue(
      new PayFromWalletError("insufficient_sol", "balance", "no SOL"),
    );
    renderPanel();
    await review();
    expect(
      await screen.findByText("Not enough SOL for the network fee"),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Review" })).toBeTruthy();
  });

  it("stays blocked after Back and a new pick, as a remount does", async () => {
    mock.prepare.mockResolvedValue(prepared());
    mock.send.mockRejectedValue(
      new PayFromWalletError("unknown", "submit", "lost", { retryable: false }),
    );
    renderPanel();
    await review();
    fireEvent.click(
      await screen.findByRole("button", { name: "Approve in your wallet" }),
    );
    await screen.findByText(/may have been sent/);
    cleanup();
    renderPanel();
    expect(await screen.findByText(/may have been sent/)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Review" }).hasAttribute("disabled"),
    ).toBe(true);
  });

  it("blocks a second pick while the first send is still on its way", async () => {
    mock.prepare.mockResolvedValue(prepared());
    mock.send.mockReturnValue(new Promise(() => {}));
    renderPanel();
    await review();
    fireEvent.click(
      await screen.findByRole("button", { name: "Approve in your wallet" }),
    );
    await screen.findByText(/Approve in your wallet…/);
    cleanup();
    renderPanel();
    expect(await screen.findByText(/is on its way/)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Review" }).hasAttribute("disabled"),
    ).toBe(true);
  });

  it("stays blocked after a reload, once a send may have left", async () => {
    mock.prepare.mockResolvedValue(prepared());
    mock.send.mockRejectedValue(
      new PayFromWalletError("unknown", "submit", "lost", { retryable: false }),
    );
    renderPanel();
    await review();
    fireEvent.click(
      await screen.findByRole("button", { name: "Approve in your wallet" }),
    );
    await screen.findByText(/may have been sent/);
    reload();
    expect(await screen.findByText(/may have been sent/)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Review" }).hasAttribute("disabled"),
    ).toBe(true);
  });

  it("stays blocked after a reload while the wallet is open", async () => {
    mock.prepare.mockResolvedValue(prepared());
    mock.send.mockReturnValue(new Promise(() => {}));
    renderPanel();
    await review();
    fireEvent.click(
      await screen.findByRole("button", { name: "Approve in your wallet" }),
    );
    await screen.findByText(/Approve in your wallet…/);
    reload();
    expect(await screen.findByText(/may have been sent/)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Review" }).hasAttribute("disabled"),
    ).toBe(true);
  });

  it("clears the block when a send fails before it left", async () => {
    mock.prepare.mockResolvedValue(prepared());
    mock.send.mockRejectedValue(
      new PayFromWalletError("rejected", "submit", "declined"),
    );
    renderPanel();
    await review();
    fireEvent.click(
      await screen.findByRole("button", { name: "Approve in your wallet" }),
    );
    await screen.findByText("You cancelled the signature");
    reload();
    await screen.findByText(/^Balance: /);
    expect(screen.queryByText(/may have been sent/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Review" }).hasAttribute("disabled"),
    ).toBe(false);
  });

  it("opens no wallet when the browser cannot store the block", async () => {
    // Another tab could not see the send, so it could send it again.
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });
    try {
      mock.prepare.mockResolvedValue(prepared());
      renderPanel();
      await review();
      fireEvent.click(
        await screen.findByRole("button", { name: "Approve in your wallet" }),
      );
      expect(await screen.findByText(/cannot save the payment/)).toBeTruthy();
      expect(mock.send).not.toHaveBeenCalled();
      expect(screen.queryByText(/may have been sent/)).toBeNull();
    } finally {
      setItem.mockRestore();
    }
  });

  it("opens no wallet while another tab holds the payment lock", async () => {
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: (
          _name: string,
          _options: unknown,
          task: (lock: null) => unknown,
        ) => Promise.resolve(task(null)),
      },
    });
    mock.prepare.mockResolvedValue(prepared());
    renderPanel();
    await review();
    fireEvent.click(
      await screen.findByRole("button", { name: "Approve in your wallet" }),
    );
    expect(await screen.findByText("A payment is on its way")).toBeTruthy();
    expect(mock.send).not.toHaveBeenCalled();
  });

  it("opens no wallet when another tab recorded a send before the lock", async () => {
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: (
          _name: string,
          _options: unknown,
          task: (lock: object) => unknown,
        ) => {
          // The other tab wrote its record after this tab's first check.
          localStorage.setItem(
            `leaguefun.solpay.did:privy:abc:${SEEKER}`,
            JSON.stringify({ until: Date.now() + 60_000 }),
          );
          return Promise.resolve(task({}));
        },
      },
    });
    mock.prepare.mockResolvedValue(prepared());
    renderPanel();
    await review();
    fireEvent.click(
      await screen.findByRole("button", { name: "Approve in your wallet" }),
    );
    expect(await screen.findByText(/may have been sent/)).toBeTruthy();
    expect(mock.send).not.toHaveBeenCalled();
  });

  it("never sends a transfer reviewed for another wallet", async () => {
    const OTHER = "DRpbCBMxVnDK7maPM5tGv6MvB3v1sRMC86PZ8okm21hy";
    mock.prepare.mockResolvedValue(prepared());
    const view = renderPanel();
    await review();
    await screen.findByRole("button", { name: "Approve in your wallet" });
    view.rerender(OTHER);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Approve in your wallet" }),
      ).toBeNull(),
    );
    expect(mock.send).not.toHaveBeenCalled();
  });

  it("does not block after a refusal at review, which sent nothing", async () => {
    mock.prepare.mockRejectedValue(
      new PayFromWalletError("unknown", "balance", "refused", {
        retryable: false,
      }),
    );
    renderPanel();
    await review();
    await screen.findByText("refused");
    expect(screen.queryByText(/may have been sent/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Review" }).hasAttribute("disabled"),
    ).toBe(false);
  });
});
