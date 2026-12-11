import { PayFromWalletError, payFromWalletCopy } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PayFromWalletPanel } from "./PayFromWalletPanel";

const SOURCE = "0x00000000000000000000000000000000000000bb" as const;
const WALLET = "0x00000000000000000000000000000000000000aa" as const;

const mock = vi.hoisted(() => ({
  balance: 10_000_000n as bigint | null,
  pay: {
    busy: false,
    error: null as unknown,
    result: null as unknown,
    saved: null as { value: string } | null,
    run: vi.fn(),
  },
}));

vi.mock("@leaguefun/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@leaguefun/core")>()),
  usdcBalanceQuery: () => ({
    queryKey: ["balance"],
    queryFn: () =>
      mock.balance === null
        ? Promise.reject(new Error("rpc"))
        : Promise.resolve(mock.balance),
  }),
}));
vi.mock("../hooks/usePayFromWallet", () => ({
  usePayFromWallet: () => mock.pay,
}));

function renderPanel(join?: Parameters<typeof PayFromWalletPanel>[0]["join"]) {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <PayFromWalletPanel
        source={SOURCE}
        walletAddress={WALLET}
        join={join}
        copy={payFromWalletCopy("web")}
      />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mock.balance = 10_000_000n;
  mock.pay = {
    busy: false,
    error: null,
    result: null,
    saved: null,
    run: vi.fn(),
  };
});
afterEach(cleanup);

describe("PayFromWalletPanel", () => {
  it("shows the brought wallet's address and USDC balance", async () => {
    renderPanel();
    expect(screen.getByText(SOURCE)).toBeTruthy();
    expect(await screen.findByText("Balance: 10.00 USDC")).toBeTruthy();
  });

  it("pays the join's shortfall in one action", async () => {
    const onPay = vi.fn();
    renderPanel({ shortfall: 3_000_000n, onPay });
    const button = await screen.findByRole("button", { name: "Pay 3.00 USDC" });
    await screen.findByText("Balance: 10.00 USDC");
    fireEvent.click(button);
    expect(onPay).toHaveBeenCalledWith(SOURCE);
  });

  it("names the signed payment, not a smaller shortfall, when one can still land", async () => {
    // Signed 10.00, the submit failed, 8.00 arrived another way.
    const onPay = vi.fn();
    renderPanel({ shortfall: 2_000_000n, signed: 10_000_000n, onPay });
    const button = await screen.findByRole("button", {
      name: "Finish the signed payment of 10.00 USDC",
    });
    expect(screen.queryByRole("button", { name: "Pay 2.00 USDC" })).toBeNull();
    await screen.findByText("Balance: 10.00 USDC");
    fireEvent.click(button);
    expect(onPay).toHaveBeenCalledWith(SOURCE);
  });

  it("refuses a join shortfall the brought wallet cannot cover", async () => {
    mock.balance = 1_000_000n;
    renderPanel({ shortfall: 3_000_000n, onPay: vi.fn() });
    expect(
      await screen.findByText("This wallet holds less than 3.00 USDC."),
    ).toBeTruthy();
    expect(
      (
        screen.getByRole("button", {
          name: "Pay 3.00 USDC",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it("moves the amount the player enters outside a join", async () => {
    renderPanel();
    await screen.findByText("Balance: 10.00 USDC");
    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: "2.5" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Pay" }));
    expect(mock.pay.run).toHaveBeenCalledWith(2_500_000n);
  });

  it("holds a new payment until the signed one is settled", async () => {
    mock.pay.saved = { value: "4000000" };
    renderPanel();
    await screen.findByText("Balance: 10.00 USDC");
    expect(
      (screen.getByRole("button", { name: "Pay" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      screen.getByText(
        "You signed a payment of 4.00 USDC. Finish it before you pay again.",
      ),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Finish the signed payment" }),
    );
    expect(mock.pay.run).toHaveBeenCalledWith(4_000_000n);
  });

  it("waits for the brought wallet's balance before a join payment", () => {
    mock.balance = null;
    renderPanel({ shortfall: 3_000_000n, onPay: vi.fn() });
    expect(
      (
        screen.getByRole("button", {
          name: "Pay 3.00 USDC",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it("refuses more than the brought wallet holds", async () => {
    renderPanel();
    await screen.findByText("Balance: 10.00 USDC");
    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: "11" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Pay" }));
    expect(screen.getByRole("alert").textContent).toBe(
      "That is more USDC than this wallet holds.",
    );
    expect(mock.pay.run).not.toHaveBeenCalled();
  });

  it("explains an undeployed smart wallet", () => {
    mock.pay.error = new PayFromWalletError(
      "undeployed_smart_wallet",
      "sign",
      "raw",
      { retryable: false },
    );
    renderPanel();
    expect(
      screen.getByText(
        "This wallet is not active yet on Base. Pay with another method.",
      ),
    ).toBeTruthy();
  });

  it("says the balance is unavailable when the read fails", async () => {
    mock.balance = null;
    renderPanel();
    expect(await screen.findByText("Balance unavailable")).toBeTruthy();
  });
});
