import { WithdrawError } from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WithdrawModal } from "./WithdrawModal";

/**
 * The review is the only confirmation for a League.fun wallet, which signs
 * with no Privy prompt. So the confirm re-checks what the review showed: a
 * wallet switch or a balance drop while the review is open sends nothing.
 */

const WALLET = "0x00000000000000000000000000000000000000aa" as const;
const OTHER = "0x00000000000000000000000000000000000000bb" as const;
const DEST = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const SOLANA_WALLET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

const SOLANA_KEY = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const SOLANA = {
  key: SOLANA_KEY,
  name: "Solana",
  encoding: "solana" as const,
  deployment_id: "lfd1_solana",
  explorer_tx: "",
  explorer_address: "",
  payment_token: "Mint",
  token_decimals: 6,
};

const BASE = {
  ...SOLANA,
  key: "eip155:31337",
  name: "Local EVM",
  encoding: "evm" as const,
  deployment_id: "lfd1_base",
};

const state = vi.hoisted(() => ({
  walletAddress: null as `0x${string}` | null,
  run: vi.fn(),
  chains: [] as unknown[] | undefined,
  fixed: null as unknown,
  solanaAddress: null as string | null,
  solanaBalance: 0n,
  baseBalance: 0n,
  pending: false,
  error: null as WithdrawError | null,
}));

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    walletAddress: state.walletAddress,
    embeddedWallets: [{ address: state.walletAddress }],
    linkedExternalWallets: [],
  }),
}));

vi.mock("../hooks/useWithdraw", () => ({
  useWithdraw: () => ({
    step: null,
    error: state.error,
    result: null,
    busy: false,
    run: state.run,
    reset: () => {},
    possiblySent: null,
    dismissPossiblySent: () => {},
  }),
}));

// Base only here: the Solana send and the chain list stay idle.
vi.mock("../hooks/useSolanaWithdraw", () => ({
  useSolanaWithdraw: () => ({
    step: null,
    error: null,
    result: null,
    busy: false,
    run: vi.fn(),
    reset: () => {},
  }),
}));

vi.mock("../hooks/useChains", () => ({
  useChainScope: () => ({
    chains: state.chains,
    fixed: state.fixed,
    choices: state.fixed ? [state.fixed] : (state.chains ?? []),
  }),
}));

vi.mock("../hooks/useChainBalances", () => ({
  useChainBalances: () => ({
    balances: [
      { chain: SOLANA_KEY, amount: state.solanaBalance },
      { chain: BASE.key, amount: state.baseBalance },
    ],
    pending: state.pending,
  }),
}));

vi.mock("../hooks/useChainWallet", () => ({
  useChainWallet: () => ({ address: state.solanaAddress }),
}));

vi.mock("../lib/chain", () => ({
  explorerTxUrl: (hash: string) => `https://scan.test/tx/${hash}`,
}));

function view(balance: bigint) {
  return (
    <ToastProvider>
      <WithdrawModal open onClose={() => {}} balance={balance} />
    </ToastProvider>
  );
}

function review(amount: string) {
  fireEvent.change(screen.getByLabelText("Destination address"), {
    target: { value: DEST },
  });
  fireEvent.change(screen.getByLabelText("Amount"), {
    target: { value: amount },
  });
  fireEvent.click(screen.getByRole("button", { name: "Withdraw" }));
}

beforeEach(() => {
  state.walletAddress = WALLET;
  state.run.mockReset();
  state.chains = [];
  state.fixed = null;
  state.solanaAddress = null;
  state.solanaBalance = 0n;
  state.baseBalance = 0n;
  state.pending = false;
  state.error = null;
});

afterEach(cleanup);

describe("WithdrawModal — the source", () => {
  it("withdraws from the Base wallet and lists Solana as not live", () => {
    render(view(20_000_000n));
    expect(screen.getByText("From your Base wallet")).toBeTruthy();
    const solana = screen.getByText("From your Solana wallet");
    expect(solana.textContent).toContain("Available soon");
    // A statement, not a choice: nothing to pick between the two.
    expect(screen.queryByRole("group")).toBeNull();
  });

  it("offers both wallets, Solana first, once the box runs Solana and the session has a Solana wallet", () => {
    state.chains = [SOLANA, BASE];
    state.solanaAddress = SOLANA_WALLET;
    render(view(20_000_000n));
    const group = screen.getByRole("group", { name: "Withdraw from" });
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios.map((radio) => radio.value)).toEqual(["solana", "base"]);
    // A tie goes to Solana.
    expect(radios[0]?.checked).toBe(true);
    expect(group.textContent).not.toContain("Available soon");
  });

  it("starts on the wallet that holds more USDC, and keeps it once the player types", () => {
    state.chains = [SOLANA, BASE];
    state.solanaAddress = SOLANA_WALLET;
    state.baseBalance = 20_000_000n;
    const { rerender } = render(view(20_000_000n));
    const base = () =>
      screen.getByRole("radio", {
        name: /From your Base wallet/,
      }) as HTMLInputElement;
    expect(base().checked).toBe(true);

    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: "1" },
    });
    state.solanaBalance = 90_000_000n;
    rerender(view(20_000_000n));
    expect(base().checked).toBe(true);
  });

  it("waits for the balances before it picks a wallet", () => {
    state.chains = [SOLANA, BASE];
    state.solanaAddress = SOLANA_WALLET;
    state.pending = true;
    const { rerender } = render(view(20_000_000n));
    const radios = () => screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios().some((radio) => radio.checked)).toBe(false);
    expect(
      (screen.getByRole("button", { name: "Withdraw" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    // Typing before the read settles does not pin the default.
    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: "1" },
    });
    state.pending = false;
    state.baseBalance = 20_000_000n;
    rerender(view(20_000_000n));
    expect(
      (screen.getByRole("radio", { name: /Base/ }) as HTMLInputElement).checked,
    ).toBe(true);
  });

  it("spends only the Solana wallet on a page the URL fixes to Solana", () => {
    state.chains = [SOLANA, BASE];
    state.fixed = SOLANA;
    state.solanaAddress = SOLANA_WALLET;
    render(view(20_000_000n));
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByText("From your Solana wallet")).toBeTruthy();
    expect(screen.queryByText("From your Base wallet")).toBeNull();
    expect(screen.getByPlaceholderText("Solana wallet address")).toBeTruthy();
  });

  it("shows the Solana wallet as being set up on a Solana page, never the Base one", () => {
    state.chains = [SOLANA, BASE];
    state.fixed = SOLANA;
    render(view(20_000_000n));
    expect(screen.getByText("From your Solana wallet").textContent).toContain(
      "Setting up",
    );
    expect(screen.queryByText("From your Base wallet")).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Withdraw" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("spends only the Base wallet on a page the URL fixes to Base", () => {
    state.chains = [SOLANA, BASE];
    state.fixed = BASE;
    state.solanaAddress = SOLANA_WALLET;
    render(view(20_000_000n));
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByText("From your Base wallet")).toBeTruthy();
    expect(screen.queryByText(/From your Solana wallet/)).toBeNull();
  });

  it("shows no Solana row while the chain list loads", () => {
    state.chains = undefined;
    render(view(20_000_000n));
    expect(screen.getByText("From your Base wallet")).toBeTruthy();
    expect(screen.queryByText("Available soon")).toBeNull();
  });

  it("draws the Solana logo in the Solana review", () => {
    state.chains = [SOLANA, BASE];
    state.solanaBalance = 9_000_000n;
    state.solanaAddress = SOLANA_WALLET;
    render(
      <ToastProvider>
        <WithdrawModal open onClose={() => {}} balance={0n} />
      </ToastProvider>,
    );
    fireEvent.click(
      screen.getByRole("radio", { name: /From your Solana wallet/ }),
    );
    fireEvent.change(screen.getByLabelText("Destination address"), {
      target: { value: "DRpbCBMxVnDK7maPM5tGv6MvB3v1sRMC86PZ8okm21hy" },
    });
    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: "1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Withdraw" }));
    const address = screen.getByText(
      "DRpbCBMxVnDK7maPM5tGv6MvB3v1sRMC86PZ8okm21hy",
    );
    expect(
      address.closest("p")?.querySelector('[data-chain-logo="solana"]'),
    ).not.toBeNull();
  });

  it("drops the pill on Base once the box runs Solana", () => {
    state.chains = [SOLANA];
    render(view(20_000_000n));
    expect(screen.getByText("From your Base wallet")).toBeTruthy();
    expect(screen.queryByText("Available soon")).toBeNull();
  });
});

describe("WithdrawModal — review and confirm", () => {
  it("prints the full recipient, the amount and the fee before sending", () => {
    render(view(20_000_000n));
    review("12.50");

    expect(screen.getByText(DEST)).toBeTruthy();
    expect(screen.getByText("12.50 USDC")).toBeTruthy();
    expect(screen.getByText(/network fee/)).toBeTruthy();
    expect(state.run).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Confirm withdraw" }));
    // The reviewed wallet and balance travel, so a send from another tab or
    // an account switch during the browser-lock wait is caught.
    expect(state.run).toHaveBeenCalledWith({
      from: WALLET,
      to: DEST,
      amount: 12_500_000n,
      reviewedBalance: 20_000_000n,
    });
  });

  it("sends nothing when the wallet changed after the review", () => {
    const { rerender } = render(view(20_000_000n));
    review("1");

    state.walletAddress = OTHER;
    rerender(view(20_000_000n));
    fireEvent.click(screen.getByRole("button", { name: "Confirm withdraw" }));

    expect(state.run).not.toHaveBeenCalled();
    expect(
      screen.getByText(
        "Your wallet changed. Check the details and send again.",
      ),
    ).toBeTruthy();
  });

  it("answers a confirm with no wallet, rather than ignoring the click", () => {
    state.walletAddress = null;
    render(view(20_000_000n));
    review("1");

    fireEvent.click(screen.getByRole("button", { name: "Confirm withdraw" }));

    expect(state.run).not.toHaveBeenCalled();
    expect(
      screen.getByText(
        "Your wallet changed. Check the details and send again.",
      ),
    ).toBeTruthy();
  });

  it("sends nothing when the balance dropped below the amount after the review", () => {
    const { rerender } = render(view(20_000_000n));
    review("15");

    rerender(view(10_000_000n));
    fireEvent.click(screen.getByRole("button", { name: "Confirm withdraw" }));

    expect(state.run).not.toHaveBeenCalled();
    expect(
      screen.getByText("That is more USDC than this wallet holds."),
    ).toBeTruthy();
  });
});

describe("WithdrawModal — failure copy", () => {
  it("never says a send that may have left did not go through", () => {
    const { rerender } = render(view(20_000_000n));
    review("1");
    state.error = new WithdrawError("unknown", "send", "HTTP 503", false);
    rerender(view(20_000_000n));

    expect(screen.getByText("Check before you send again")).toBeTruthy();
    expect(screen.queryByText("The withdrawal didn't go through")).toBeNull();
  });

  it("says a refused preflight did not go through", () => {
    const { rerender } = render(view(20_000_000n));
    review("1");
    state.error = new WithdrawError("unknown", "preflight", "refused", false);
    rerender(view(20_000_000n));

    expect(screen.getByText("The withdrawal didn't go through")).toBeTruthy();
  });
});
