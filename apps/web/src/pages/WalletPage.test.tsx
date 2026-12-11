import { HostTxError, StubHostAdapter } from "@leaguefun/core";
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
import { decodeFunctionData, erc20Abi } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { possiblySentStore } from "../lib/possiblySentStore";
import { WalletPage } from "./WalletPage";

/**
 * The wallet screen from the outside. The two properties with money in them: a
 * withdraw goes to the token contract with the typed recipient inside the
 * calldata, and an ambiguous failure never grows a resend button.
 */

const WALLET = "0x00000000000000000000000000000000000000aa" as const;
const USDC = "0x2222222222222222222222222222222222222222" as const;
const DEST = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;

/* lib/chain is module state, so it is mocked through a hoisted holder. */

const chainMock = vi.hoisted(() => ({
  // `undefined` is a read that answered with nothing, which is not a zero
  // balance: the page must say so rather than print 0.00 USDC.
  balance: 0n as bigint | undefined,
  balanceError: false,
  configured: true,
  readContract: vi.fn(),
}));

vi.mock("../lib/chain", () => ({
  publicClient: {
    readContract: (args: { functionName: string }) => {
      chainMock.readContract(args);
      if (chainMock.balanceError) {
        return Promise.reject(new Error("rpc unavailable"));
      }
      return Promise.resolve(chainMock.balance);
    },
    getChainId: () => Promise.resolve(31337),
    getCode: () => Promise.resolve("0x"),
  },
  gatewayAddress: "0x1111111111111111111111111111111111111111",
  // Must be a literal: vi.mock factories hoist above the const declarations.
  usdcAddress: "0x2222222222222222222222222222222222222222",
  // A getter, so a test can take the chain away: `chainMock` is hoisted, so
  // reading it lazily is what keeps the factory's hoisting rule intact.
  get chainConfigured() {
    return chainMock.configured;
  },
  ZERO_ADDRESS: "0x0000000000000000000000000000000000000000",
  explorerTxUrl: (hash: string) => `https://scan.test/tx/${hash}`,
  explorerAddressUrl: (address: string) =>
    `https://scan.test/address/${address}`,
}));

const SOLANA = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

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
    key: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
    name: "Solana Devnet",
    encoding: "solana",
    deployment_id: "lfd1_solana",
    explorer_tx: "",
    explorer_address: "",
    payment_token: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
    token_decimals: 6,
  },
];

const solanaMock = vi.hoisted(() => ({ balance: 0n as bigint }));

// The wallet list reads the Solana balance over the one Solana RPC client.
vi.mock("../lib/solanaRpc", () => ({
  solanaRpc: {
    call: () =>
      Promise.resolve({
        value: [
          {
            data: {
              parsed: {
                info: { tokenAmount: { amount: String(solanaMock.balance) } },
              },
            },
          },
        ],
      }),
  },
}));

vi.mock("../lib/solana", () => ({
  solanaExplorerUrl: () => null,
}));

/* Signed in against a stub host whose sends the tests script. */

const authMock = vi.hoisted(() => ({
  walletAddress: null as `0x${string}` | null,
  embeddedWallets: [] as {
    address: `0x${string}`;
    walletIndex: number | null;
    connected: boolean;
  }[],
  host: null as unknown,
  solanaWalletAddress: null as string | null,
}));

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    ready: true,
    did: "did:privy:me",
    isAuthenticated: true,
    walletAddress: authMock.walletAddress,
    embeddedWallets: authMock.embeddedWallets,
    linkedExternalWallets: [],
    login: () => Promise.resolve(),
    logout: () => Promise.resolve(),
    host: authMock.host,
    solanaWalletAddress: authMock.solanaWalletAddress,
  }),
}));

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
        <MemoryRouter initialEntries={["/wallet"]}>
          <WalletPage />
        </MemoryRouter>
      </ToastProvider>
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
  authMock.walletAddress = WALLET;
  // One embedded wallet, so the recover-funds card must stay invisible.
  authMock.embeddedWallets = [
    { address: WALLET, walletIndex: 0, connected: true },
  ];
  authMock.host = host;
  return host;
}

function reward(amount: string) {
  return {
    league_id: "l1",
    user_id: "did:privy:me",
    wallet_address: WALLET,
    amount_bps: 5000,
    amount_usdt: amount,
    amount_usdt_decimal: "",
    claimed: false,
    claimed_at: null,
    claimed_tx_hash: null,
  };
}

beforeEach(() => {
  possiblySentStore("did:privy:me").write(null);
  chainMock.balance = 0n;
  chainMock.readContract.mockClear();
  authMock.solanaWalletAddress = null;
  solanaMock.balance = 0n;
});

afterEach(() => {
  cleanup();
  chainMock.configured = true;
  chainMock.balanceError = false;
  vi.unstubAllGlobals();
  authMock.walletAddress = null;
  authMock.host = null;
});

describe("WalletPage — overview", () => {
  it("shows unavailable, not 0.00 USDC, when the balance read fails", async () => {
    chainMock.balanceError = true;
    signIn();
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    // Scoped to the balance card: "Lifetime winnings" beside it prints its
    // own 0.00 USDC for an empty rewards list.
    const card = (await screen.findByText("USDC balance")).closest(
      "section",
    ) as HTMLElement;
    expect(await within(card).findByText("unavailable")).toBeTruthy();
    expect(within(card).queryByText("0.00 USDC")).toBeNull();
  });

  it("shows unavailable, not 0.00 USDC, when the read settles with no amount", async () => {
    // A disabled or never-run read leaves the query settled and empty. Zero is
    // an empty wallet, which this is not.
    chainMock.balance = undefined;
    signIn();
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    const card = (await screen.findByText("USDC balance")).closest(
      "section",
    ) as HTMLElement;
    expect(await within(card).findByText("unavailable")).toBeTruthy();
    expect(within(card).queryByText("0.00 USDC")).toBeNull();
  });

  it("shows the on-chain USDC balance, the address, and the explorer history link", async () => {
    signIn();
    chainMock.balance = 20_000_000n;
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    expect(await screen.findByText("20.00 USDC")).toBeTruthy();
    expect(screen.getByText(WALLET)).toBeTruthy();
    // No API serves a transaction list, so each wallet links the explorer.
    const explorer = screen.getByRole("link", {
      name: "Open the Base wallet in the explorer",
    });
    expect(explorer.getAttribute("href")).toBe(
      `https://scan.test/address/${WALLET}`,
    );
  });

  it("shows the REAL reward sum where legacy showed a hardcoded $45,000", async () => {
    signIn();
    stubApi({
      "/users/self/rewards": [reward("12500000"), reward("3000000")],
    });
    renderPage();

    expect(await screen.findByText("15.50 USDC")).toBeTruthy();
    expect(screen.getByText("Lifetime winnings")).toBeTruthy();
  });

  it("explains a not-yet-hydrated wallet instead of rendering dead controls", () => {
    // walletAddress is a session attribute: null while Privy hydrates, even
    // for a signed-in user.
    authMock.host = new StubHostAdapter({ did: "did:privy:me" });
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    expect(screen.getByText(/still being set up/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Deposit" })).toBeNull();
  });

  it("says that each wallet pays on its own chain when the total adds both", async () => {
    signIn();
    chainMock.balance = 20_000_000n;
    solanaMock.balance = 3_500_000n;
    authMock.solanaWalletAddress = SOLANA;
    stubApi({ "/users/self/rewards": [], "/chains": CHAINS });
    renderPage();

    expect(await screen.findByText("23.50 USDC")).toBeTruthy();
    expect(
      screen.getByText("Each wallet pays for leagues on its own chain."),
    ).toBeTruthy();
  });

  it("lists both wallets while the Base wallet is still being set up", () => {
    authMock.host = new StubHostAdapter({ did: "did:privy:me" });
    authMock.solanaWalletAddress = SOLANA;
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    const base = document.querySelector('[data-wallet="base"]') as HTMLElement;
    const solana = document.querySelector(
      '[data-wallet="solana"]',
    ) as HTMLElement;
    expect(within(base).getByText("Setting up…")).toBeTruthy();
    expect(within(solana).getByText(SOLANA)).toBeTruthy();
  });

  it("offers Solana deposit and withdraw while the Base wallet is still being set up", async () => {
    authMock.host = new StubHostAdapter({ did: "did:privy:me" });
    authMock.solanaWalletAddress = SOLANA;
    solanaMock.balance = 2_000_000n;
    stubApi({ "/users/self/rewards": [], "/chains": CHAINS });
    renderPage();

    expect(screen.getByText(/still being set up/)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Deposit" }));
    const deposit = screen.getByRole("dialog");
    expect(within(deposit).getByText(SOLANA)).toBeTruthy();
    fireEvent.click(within(deposit).getByRole("button", { name: "Done" }));

    fireEvent.click(screen.getByRole("button", { name: "Withdraw" }));
    const withdraw = await screen.findByRole("dialog", { name: "Withdraw" });
    // The Base wallet does not exist yet, so Solana is the only source.
    expect(within(withdraw).getByText("From your Solana wallet")).toBeTruthy();
    expect(within(withdraw).queryByRole("radio")).toBeNull();
  });

  it("offers no Solana actions on a box that runs no Solana chain", async () => {
    authMock.host = new StubHostAdapter({ did: "did:privy:me" });
    authMock.solanaWalletAddress = SOLANA;
    stubApi({ "/users/self/rewards": [], "/chains": CHAINS.slice(0, 1) });
    renderPage();

    await waitFor(() =>
      expect(
        document.querySelector('[data-wallet="solana"]')?.textContent,
      ).toContain("Not on this network"),
    );
    expect(screen.queryByRole("button", { name: "Deposit" })).toBeNull();
  });
});

describe("WalletPage — deposit", () => {
  it("shows a locally-rendered QR and the full address with the USDC-only warning", async () => {
    signIn();
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Deposit" }));

    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Base" }));
    // The QR renders in-page: fetching one would send the address to a third
    // party.
    expect(
      await screen.findByRole("img", {
        name: `QR code for wallet address ${WALLET}`,
      }),
    ).toBeTruthy();
    expect(screen.getByText("Destination address")).toBeTruthy();
    expect(screen.getByText(/only supports USDC/)).toBeTruthy();
  });
});

describe("WalletPage — no sheet until asked", () => {
  it("opens nothing on arrival", async () => {
    signIn();
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    await screen.findByText(WALLET);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("WalletPage — withdraw", () => {
  async function openWithdraw() {
    fireEvent.click(await screen.findByRole("button", { name: "Withdraw" }));
    return screen.getByRole("dialog");
  }

  function fillAndSubmit(to: string, amount: string) {
    fireEvent.change(screen.getByLabelText("Destination address"), {
      target: { value: to },
    });
    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: amount },
    });
    // The dialog's footer submit; the page-level button sits behind it.
    const buttons = screen.getAllByRole("button", { name: "Withdraw" });
    fireEvent.click(buttons[buttons.length - 1] as HTMLElement);
  }

  function confirmButton() {
    return screen.getByRole("button", {
      name: "Confirm withdraw",
    }) as HTMLButtonElement;
  }

  /** Fill, review, and confirm: the path that sends. */
  function fillAndConfirm(to: string, amount: string) {
    fillAndSubmit(to, amount);
    fireEvent.click(confirmButton());
  }

  function withdrawForm() {
    return screen.getByRole("dialog").querySelector("form") as HTMLFormElement;
  }

  it("sends transfer() to the token contract and shows the receipt", async () => {
    const host = signIn();
    chainMock.balance = 20_000_000n;
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    await openWithdraw();
    fillAndSubmit(DEST, "12.50");
    // The League.fun wallet signs with no Privy prompt, so this review is the
    // only place the player sees the full recipient before money moves.
    expect(screen.getByText(DEST)).toBeTruthy();
    expect(screen.getByText("12.50 USDC")).toBeTruthy();
    expect(host.sentTransactions).toHaveLength(0);
    fireEvent.click(confirmButton());

    await waitFor(() => {
      expect(host.sentTransactions).toHaveLength(1);
    });
    const tx = host.sentTransactions[0];
    // To the token, recipient inside the calldata: that is what makes this a
    // USDC withdraw and not an ETH send.
    expect(tx?.to).toBe(USDC);
    const decoded = decodeFunctionData({
      abi: erc20Abi,
      data: tx?.data as `0x${string}`,
    });
    expect(decoded.functionName).toBe("transfer");
    expect(decoded.args).toEqual([DEST, 12_500_000n]);
    // The signing intent names the full typed recipient.
    expect(tx?.intent?.description).toContain(DEST);

    expect(await screen.findByText("Sent")).toBeTruthy();
    const txLink = screen.getByRole("link", { name: "View transaction" });
    expect(txLink.getAttribute("href")).toMatch(/^https:\/\/scan\.test\/tx\//);
  });

  it("refuses a mistyped address in the form — no signature asked", async () => {
    const host = signIn();
    chainMock.balance = 20_000_000n;
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    await openWithdraw();
    fillAndSubmit(DEST.slice(0, -1), "1");

    expect(
      await screen.findByText("Enter a valid destination address (0x…)."),
    ).toBeTruthy();
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("refuses an amount above the balance", async () => {
    const host = signIn();
    chainMock.balance = 1_000_000n;
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    await openWithdraw();
    fillAndSubmit(DEST, "2");

    expect(
      await screen.findByText("That is more USDC than this wallet holds."),
    ).toBeTruthy();
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("keeps a wallet rejection retryable", async () => {
    const host = signIn();
    chainMock.balance = 20_000_000n;
    host.nextTxError = new HostTxError("rejected", "user said no");
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    await openWithdraw();
    fillAndConfirm(DEST, "1");

    expect(
      await screen.findByText("You cancelled the transaction"),
    ).toBeTruthy();
    // Nothing broadcast, so the submit stays available.
    expect(confirmButton().disabled).toBe(false);
  });

  it("submits on Enter — the fields sit in a form owned by the footer's submit button", async () => {
    const host = signIn();
    chainMock.balance = 20_000_000n;
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    await openWithdraw();
    const amountField = screen.getByLabelText("Amount");
    fireEvent.change(screen.getByLabelText("Destination address"), {
      target: { value: DEST },
    });
    fireEvent.change(amountField, { target: { value: "1" } });

    // The submit button sits in the modal's footer slot, outside the form. The
    // `form` attribute is what makes Enter perform implicit submission.
    const form = amountField.closest("form");
    expect(form, "the withdraw fields must sit inside a form").not.toBeNull();
    const buttons = screen.getAllByRole("button", { name: "Withdraw" });
    const footerSubmit = buttons[buttons.length - 1] as HTMLButtonElement;
    expect(footerSubmit.getAttribute("type")).toBe("submit");
    expect(footerSubmit.getAttribute("form")).toBe(
      (form as HTMLFormElement).id,
    );

    // The first Enter opens the review; the second sends.
    fireEvent.submit(form as HTMLFormElement);
    expect(screen.getByText(DEST)).toBeTruthy();
    expect(host.sentTransactions).toHaveLength(0);
    fireEvent.submit(withdrawForm());
    await waitFor(() => expect(host.sentTransactions).toHaveLength(1));
  });

  it("Enter cannot resend past a dead submit after a possibly-broadcast failure", async () => {
    // The button disables itself when `retryable === false`, but a form also
    // submits from its fields. Without the shared guard, Enter in the amount
    // box is a resend path the button never offered.
    const host = signIn();
    chainMock.balance = 20_000_000n;
    host.nextTxError = new HostTxError("timeout", "wallet timed out");
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    await openWithdraw();
    fillAndConfirm(DEST, "1");
    expect(await screen.findByText("Still confirming")).toBeTruthy();
    host.nextTxError = null;

    fireEvent.submit(withdrawForm());
    // Back would clear the error, and with it the guard.
    expect(
      (screen.getByRole("button", { name: "Back" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    // The dialog's own Close stays, so the player is never stuck.
    expect(
      screen
        .getAllByRole("button", { name: "Close" })
        .some((button) => !(button as HTMLButtonElement).disabled),
    ).toBe(true);

    // Nothing new goes out; the possibly-broadcast transfer stays the only one.
    await waitFor(() => expect(host.sentTransactions).toHaveLength(0));
  });

  it("NEVER offers a resend after a possibly-broadcast failure (PR #23)", async () => {
    const host = signIn();
    chainMock.balance = 20_000_000n;
    host.nextTxError = new HostTxError("timeout", "wallet timed out");
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    await openWithdraw();
    fillAndConfirm(DEST, "1");

    expect(await screen.findByText("Still confirming")).toBeTruthy();
    expect(
      screen.getByText("Don't resend — check the explorer first"),
    ).toBeTruthy();
    // The submit is dead: a resent transfer is money sent twice.
    expect(confirmButton().disabled).toBe(true);
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("keeps a possibly-sent transfer blocking after the dialog closes and reopens", async () => {
    // Closing resets the dialog. The marker must outlive it, or a reopen is a
    // second silent send of the same money.
    const host = signIn();
    chainMock.balance = 20_000_000n;
    host.nextTxError = new HostTxError("timeout", "wallet timed out");
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    await openWithdraw();
    fillAndConfirm(DEST, "1");
    expect(await screen.findByText("Still confirming")).toBeTruthy();
    host.nextTxError = null;

    fireEvent.click(
      screen.getAllByRole("button", { name: "Close" })[0] as HTMLElement,
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await openWithdraw();

    expect(
      screen.getByText("An earlier withdrawal may already be on its way"),
    ).toBeTruthy();
    expect(screen.getAllByText(DEST).length).toBeGreaterThan(0);
    fillAndSubmit(DEST, "1");
    expect(
      screen.queryByRole("button", { name: "Confirm withdraw" }),
    ).toBeNull();
    expect(host.sentTransactions).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "I checked, dismiss" }));
    fillAndConfirm(DEST, "1");
    await waitFor(() => expect(host.sentTransactions).toHaveLength(1));
  });

  it("says nothing was sent, with a live retry, after a warm-up timeout", async () => {
    const host = signIn();
    chainMock.balance = 20_000_000n;
    host.nextTxError = new HostTxError(
      "timeout",
      "POST /api/v1/wallets/authenticate timed out",
      { hash: null },
    );
    stubApi({ "/users/self/rewards": [] });
    renderPage();

    await openWithdraw();
    fillAndConfirm(DEST, "1");

    expect(await screen.findByText("Still confirming")).toBeTruthy();
    expect(screen.getByText(/Nothing was sent/)).toBeTruthy();
    expect(
      screen.queryByText("Don't resend — check the explorer first"),
    ).toBeNull();
    expect(confirmButton().disabled).toBe(false);
  });
});
