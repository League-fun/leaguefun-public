import { type ChainInfo, StubHostAdapter } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WithdrawModal } from "./WithdrawModal";

const SOL_WALLET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const TO = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
/** The associated token accounts of SOL_WALLET and TO for MINT. */
const SOURCE = "F4YA4H7HeXLCvjLRKdh56FgE4cyHpPqLP1VCM6fEqEmX";
const DESTINATION = "6aV5vd2akSRVv4WXYFWxAae3uMiw7LoARhzY3FpaGz5k";
const CHAIN: ChainInfo = {
  key: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  name: "Local Solana",
  encoding: "solana",
  deployment_id: "lfd1_solana",
  explorer_tx: "",
  explorer_address: "",
  payment_token: MINT,
  token_decimals: 6,
  lookup_tables: [],
};

const BASE_WALLET = "0x00000000000000000000000000000000000000aa";
const BASE_CHAIN: ChainInfo = {
  ...CHAIN,
  key: "eip155:31337",
  name: "Local EVM",
  encoding: "evm",
  deployment_id: "lfd1_base",
};

const session = vi.hoisted(() => ({
  host: null as unknown,
  walletAddress: null as string | null,
}));

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    host: session.host,
    walletAddress: session.walletAddress,
    embeddedWallets: [],
    linkedExternalWallets: [],
  }),
}));
vi.mock("../hooks/useChains", () => ({
  useChains: () => [CHAIN, BASE_CHAIN],
  useChainScope: () => ({
    fixed: null,
    choices: [CHAIN, BASE_CHAIN],
    chains: [CHAIN, BASE_CHAIN],
    multi: true,
  }),
}));
vi.mock("../hooks/useChainBalances", () => ({
  useChainBalances: () => ({
    balances: [{ chain: CHAIN.key, amount: 5_000_000n }],
    pending: false,
  }),
}));
vi.mock("../hooks/useChainWallet", () => ({
  useChainWallet: () => ({ address: SOL_WALLET }),
}));
vi.mock("../lib/chain", () => ({
  publicClient: {},
  usdcAddress: "0x2222222222222222222222222222222222222222",
  explorerAddressUrl: () => null,
  explorerTxUrl: () => null,
}));

const WIRE = {
  encoding: "solana",
  chain: CHAIN.key,
  deployment_id: CHAIN.deployment_id,
  from: SOL_WALLET,
  instructions: [
    {
      // TransferChecked of 2.5 USDC at 6 decimals.
      program: TOKEN_PROGRAM,
      data: "DKAlJgAAAAAABg==",
      accounts: [
        meta(SOURCE, false, true),
        meta(MINT),
        meta(DESTINATION, false, true),
        meta(SOL_WALLET, true),
      ],
    },
  ],
  lookup_tables: [],
};

function meta(pubkey: string, is_signer = false, is_writable = false) {
  return { pubkey, is_signer, is_writable };
}

function stubWithdraw() {
  const fetchMock = vi.fn((url: string) =>
    Promise.resolve({
      ok: new URL(url).pathname === "/users/self/solana/withdraw",
      status: 200,
      json: () => Promise.resolve(WIRE),
      text: () => Promise.resolve(""),
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function openWithdraw(): Promise<HTMLElement> {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <WithdrawModal open onClose={() => {}} balance={1_000_000n} />
    </QueryClientProvider>,
  );
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(
    within(dialog).getByRole("radio", { name: /From your Solana wallet/ }),
  );
  return dialog;
}

function fill(dialog: HTMLElement, to: string, amount: string) {
  fireEvent.change(within(dialog).getByLabelText("Destination address"), {
    target: { value: to },
  });
  fireEvent.change(within(dialog).getByLabelText("Amount"), {
    target: { value: amount },
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "Withdraw" }));
}

beforeEach(() => {
  session.host = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
  session.walletAddress = BASE_WALLET;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("WithdrawModal — Solana withdraw", () => {
  it("sends the API's transfer from the Solana wallet and shows the receipt", async () => {
    const fetchMock = stubWithdraw();
    const dialog = await openWithdraw();
    fill(dialog, TO, "2.5");
    // The review step names the recipient before anything is sent.
    expect(within(dialog).getByText(TO)).toBeTruthy();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Confirm withdraw" }),
    );

    expect(await within(dialog).findByText("Sent")).toBeTruthy();
    const [, init] = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith("/users/self/solana/withdraw"),
    ) as unknown as [string, { body: string }];
    expect(JSON.parse(init.body)).toEqual({
      deployment_id: "lfd1_solana",
      from: SOL_WALLET,
      to: TO,
      amount: "2500000",
    });
    const host = session.host as StubHostAdapter;
    await waitFor(() => expect(host.sentSolanaTransactions).toHaveLength(1));
    expect(host.sentSolanaTransactions[0]?.from).toBe(SOL_WALLET);
  });

  it("asks for the recipient's USDC account when it has none, and sends nothing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve({
          ok: false,
          status: 400,
          json: () =>
            Promise.resolve({ error: "recipient_token_account_missing" }),
          text: () => Promise.resolve(""),
        }),
      ),
    );
    const dialog = await openWithdraw();
    fill(dialog, TO, "2.5");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Confirm withdraw" }),
    );

    expect(
      await within(dialog).findByText("That address can't receive USDC yet"),
    ).toBeTruthy();
    expect(
      within(dialog).getByText(/needs a USDC account on Solana first/),
    ).toBeTruthy();
    expect(
      (session.host as StubHostAdapter).sentSolanaTransactions,
    ).toHaveLength(0);
  });

  it("refuses an amount above the balance before anything is asked", async () => {
    const fetchMock = stubWithdraw();
    const dialog = await openWithdraw();
    fill(dialog, TO, "6");

    expect(
      await within(dialog).findByText(
        "That is more USDC than this wallet holds.",
      ),
    ).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("spends the picked wallet's balance and starts the form over on a switch", async () => {
    stubWithdraw();
    const dialog = await openWithdraw();
    expect(within(dialog).getByText("Available: 5.00 USDC")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Amount"), {
      target: { value: "3" },
    });
    fireEvent.click(
      within(dialog).getByRole("radio", { name: /From your Base wallet/ }),
    );
    expect(within(dialog).getByText("Available: 1.00 USDC")).toBeTruthy();
    expect(
      (within(dialog).getByLabelText("Amount") as HTMLInputElement).value,
    ).toBe("");
  });

  it("refuses an EVM address", async () => {
    stubWithdraw();
    const dialog = await openWithdraw();
    fill(dialog, "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", "1");

    expect(
      await within(dialog).findByText("Enter a valid Solana wallet address."),
    ).toBeTruthy();
  });

  it("spends the Solana wallet with no picker while the Base wallet is set up", async () => {
    session.walletAddress = null;
    stubWithdraw();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <WithdrawModal open onClose={() => {}} balance={null} />
      </QueryClientProvider>,
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("radio")).toBeNull();
    expect(within(dialog).getByText("From your Solana wallet")).toBeTruthy();
    expect(within(dialog).getByText("Available: 5.00 USDC")).toBeTruthy();
  });
});
