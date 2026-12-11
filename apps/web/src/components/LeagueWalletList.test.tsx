import { leagueWallets } from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authSession } from "../test/authSession";
import { LeagueWalletList } from "./LeagueWalletList";
import { SolanaClaimRow } from "./walletParts";

vi.mock("../host/AuthProvider", async () => ({
  useAuth: (await import("../test/authSession")).useAuth,
}));
vi.mock("../lib/chain", () => ({
  explorerAddressUrl: (address: string) =>
    `https://sepolia.basescan.org/address/${address}`,
}));
vi.mock("../lib/solana", () => ({
  solanaExplorerUrl: (address: string) =>
    `https://explorer.solana.com/address/${address}?cluster=devnet`,
}));

const EVM = "0xD26F1234567890abcdef1234567890abcdef2cB0";
const SOLANA = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

beforeEach(() => authSession.reset());
afterEach(cleanup);

function row(network: "base" | "solana"): HTMLElement {
  return document.querySelector(`[data-wallet="${network}"]`) as HTMLElement;
}

describe("LeagueWalletList", () => {
  it("prints the full address on the wallet screen", () => {
    render(
      <ToastProvider>
        <LeagueWalletList
          wallets={leagueWallets({ evm: EVM, solana: SOLANA }).map(
            (wallet) => ({ ...wallet, status: { kind: "loading" } as const }),
          )}
          fullAddress
        />
      </ToastProvider>,
    );
    expect(within(row("base")).getByText(EVM)).toBeTruthy();
    expect(within(row("solana")).getByText(SOLANA)).toBeTruthy();
    expect(
      within(row("base"))
        .getByRole("link", { name: "Open the Base wallet in the explorer" })
        .getAttribute("href"),
    ).toBe(`https://sepolia.basescan.org/address/${EVM}`);
    expect(
      within(row("solana")).getByRole("button", {
        name: "Copy Solana address 7xKX…gAsU",
      }),
    ).toBeTruthy();
  });

  it("shows a quiet unavailable for a failed read, and a wallet being set up", () => {
    render(
      <ToastProvider>
        <LeagueWalletList
          wallets={leagueWallets({ evm: EVM, solana: null }).map((wallet) => ({
            ...wallet,
            status:
              wallet.network.id === "base"
                ? ({ kind: "unavailable" } as const)
                : ({ kind: "no_wallet" } as const),
          }))}
        />
      </ToastProvider>,
    );
    expect(within(row("base")).getByText("unavailable")).toBeTruthy();
    // Said once, on the address line; the figure is a dash.
    expect(within(row("solana")).getAllByText("Setting up…")).toHaveLength(1);
    expect(within(row("solana")).getByText("—")).toBeTruthy();
    expect(
      within(row("solana")).queryByRole("button", { name: /Copy/ }),
    ).toBeNull();
  });
});

describe("LeagueWalletList — a build that reads no Solana", () => {
  it("says the wallet is not on this network, not that a read failed", () => {
    render(
      <ToastProvider>
        <LeagueWalletList
          wallets={leagueWallets({ evm: EVM, solana: SOLANA }).map(
            (wallet) => ({
              ...wallet,
              status:
                wallet.network.id === "base"
                  ? ({ kind: "unavailable" } as const)
                  : ({ kind: "unconfigured" } as const),
            }),
          )}
        />
      </ToastProvider>,
    );
    expect(within(row("base")).getByText("unavailable")).toBeTruthy();
    expect(within(row("solana")).getByText("Not on this network")).toBeTruthy();
  });
});

describe("LeagueWalletList — the mini app's host signer", () => {
  it("names the Farcaster wallet and gives Solana a final state", () => {
    render(
      <ToastProvider>
        <LeagueWalletList
          wallets={leagueWallets({
            evm: EVM,
            solana: null,
            hostWallet: true,
            solanaSetup: "unsupported",
          }).map((wallet) => ({
            ...wallet,
            status: { kind: "loading" } as const,
          }))}
        />
      </ToastProvider>,
    );
    expect(within(row("base")).getByText("Farcaster wallet")).toBeTruthy();
    expect(row("base").querySelector('[data-chain-logo="base"]')).toBeTruthy();
    expect(within(row("solana")).getByText("Available soon")).toBeTruthy();
    expect(within(row("solana")).queryByText("Setting up…")).toBeNull();
  });
});

describe("LeagueWalletList — a failed Solana wallet", () => {
  it("offers to set the Solana wallet up again", () => {
    const retry = vi.fn();
    authSession.reset({
      retrySolanaWalletSetup: retry,
      solanaWalletSetup: "failed",
    });
    render(
      <ToastProvider>
        <LeagueWalletList
          wallets={leagueWallets({
            evm: EVM,
            solana: null,
            solanaSetup: "failed",
          }).map((wallet) => ({
            ...wallet,
            status: { kind: "no_wallet" } as const,
          }))}
        />
      </ToastProvider>,
    );
    expect(within(row("solana")).queryByText("Setting up…")).toBeNull();
    fireEvent.click(
      within(row("solana")).getByRole("button", {
        name: "Set up my Solana wallet",
      }),
    );
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

describe("LeagueWalletList — a failed Base wallet", () => {
  it('ends on a pointer to the one retry, not on "Setting up…"', () => {
    render(
      <ToastProvider>
        <MemoryRouter>
          <LeagueWalletList
            wallets={leagueWallets({
              evm: null,
              solana: SOLANA,
              evmSetup: "failed",
            }).map((wallet) => ({
              ...wallet,
              status: { kind: "no_wallet" } as const,
            }))}
          />
        </MemoryRouter>
      </ToastProvider>,
    );
    expect(within(row("base")).queryByText("Setting up…")).toBeNull();
    expect(
      within(row("base"))
        .getByRole("link", { name: "Open Wallet to retry" })
        .getAttribute("href"),
    ).toBe("/wallet");
  });
});

describe("SolanaClaimRow", () => {
  it("shows the Solana wallet beside the claims, with the claim not live", () => {
    authSession.reset({ solanaWalletAddress: SOLANA });
    render(<SolanaClaimRow what="Prizes" />);
    const solana = row("solana");
    expect(within(solana).getByText("Prizes on Solana")).toBeTruthy();
    expect(within(solana).getByText("7xKX…gAsU")).toBeTruthy();
    expect(within(solana).getByText("Available soon")).toBeTruthy();
    expect(within(solana).queryByRole("button")).toBeNull();
  });

  it("renders nothing signed out", () => {
    authSession.reset({ isAuthenticated: false });
    const { container } = render(<SolanaClaimRow what="Prizes" />);
    expect(container.textContent).toBe("");
  });
});
