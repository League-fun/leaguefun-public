import {
  type ChainInfo,
  type ClaimCard,
  gatewayAbi,
  StubHostAdapter,
} from "@leaguefun/core";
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
import { decodeFunctionData } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authSession } from "../test/authSession";
import { leagueListBody } from "../test/leagueList";
import { RewardsPage } from "./RewardsPage";

/**
 * One claim card per wallet per chain (DECISIONS 2026-09-23 #16), and a page
 * the URL fixes to one chain shows that chain only (#15).
 */

const WALLET = "0x00000000000000000000000000000000000000aa" as const;
const SOL_WALLET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const SOLANA_KEY = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const SOL_OTHER = "7EYnhQoR9YM3N7UoaKRoA44Uy8JeaZV3qyouov87awMs";
const SOL_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL_PROGRAM = "Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS";
/** Each wallet's associated token account for SOL_MINT. */
const SOL_DESTINATION: Record<string, string> = {
  [SOL_WALLET]: "F4YA4H7HeXLCvjLRKdh56FgE4cyHpPqLP1VCM6fEqEmX",
  [SOL_OTHER]: "3Qwh5zGrULhmJL2FeKV1J3QYWQ8WX3NXJ5pCuZAoh2J4",
};

/** claim_settlement of leaf 0 for 7 USDC, in the layout core checks. */
function solanaClaim(wallet: string) {
  const meta = (pubkey: string) => ({
    pubkey,
    is_signer: false,
    is_writable: false,
  });
  const filler = "11111111111111111111111111111111";
  return {
    program: SOL_PROGRAM,
    data: "VdBJ5Y9iU9QAAAAAAAAAAMDPagAAAAAAAAAAAA==",
    accounts: [
      filler,
      SOL_MINT,
      filler,
      filler,
      filler,
      wallet,
      SOL_DESTINATION[wallet] ?? "",
      "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    ].map(meta),
  };
}
const HASH = `0x${"ab".repeat(32)}`;

vi.mock("../lib/chain", () => ({
  publicClient: {
    readContract: (args: { functionName: string }) =>
      Promise.resolve(args.functionName === "getClaimable" ? 0n : false),
    getChainId: () => Promise.resolve(31337),
    getCode: () => Promise.resolve("0x"),
  },
  gatewayAddress: "0x1111111111111111111111111111111111111111",
  usdcAddress: "0x2222222222222222222222222222222222222222",
  chainConfigured: true,
  ZERO_ADDRESS: "0x0000000000000000000000000000000000000000",
  explorerTxUrl: (hash: string, chain?: { key: string }) =>
    chain ? `https://explorer.test/${chain.key}/tx/${hash}` : null,
}));

// No claim page exists yet, so every leaf is unpaid.
vi.mock("../lib/solanaRpc", () => ({
  solanaRpc: { call: () => Promise.resolve({ value: [null] }) },
}));

vi.mock("../host/AuthProvider", async () => ({
  useAuth: (await import("../test/authSession")).useAuth,
}));

const CHAINS: ChainInfo[] = [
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
    key: SOLANA_KEY,
    name: "Local Solana",
    encoding: "solana",
    deployment_id: "lfd1_solana",
    explorer_tx: "",
    explorer_address: "",
    payment_token: SOL_MINT,
    token_decimals: 6,
    lookup_tables: [],
    program: SOL_PROGRAM,
  },
];

const CARDS: ClaimCard[] = [
  {
    chain: "eip155:31337",
    chain_name: "Local EVM",
    deployment_id: "lfd1_base",
    encoding: "evm",
    wallet: WALLET,
    total: "4000000",
    items: [
      {
        league_id: "l1",
        league_name: "Base Cup",
        kind: "prize",
        index: 0,
        amount: "4000000",
        proof: [HASH],
        contract_league_id: "3",
      },
    ],
  },
  {
    chain: SOLANA_KEY,
    chain_name: "Local Solana",
    deployment_id: "lfd1_solana",
    encoding: "solana",
    wallet: SOL_WALLET,
    total: "7000000",
    items: [
      {
        league_id: "l2",
        league_name: "Solana Cup",
        kind: "prize",
        index: 0,
        amount: "7000000",
        proof: [],
        instruction: solanaClaim(SOL_WALLET),
      },
    ],
  },
];

function stubApi(
  rewards: unknown[] = [],
  cards: ClaimCard[] = CARDS,
  chains: ChainInfo[] = CHAINS,
) {
  const routes: Record<string, unknown> = {
    "/chains": chains,
    "/users/self/claims": { cards },
    "/users/self/rewards": rewards,
    "/leagues": leagueListBody([]),
  };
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

function renderPage(path = "/rewards") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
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
    solanaWalletAddress: SOL_WALLET,
    chainId: 31337,
  });
  authSession.isAuthenticated = true;
  authSession.walletAddress = WALLET;
  authSession.solanaWalletAddress = SOL_WALLET;
  authSession.embeddedWallets = [
    { address: WALLET, walletIndex: 0, connected: true },
  ];
  authSession.host = host;
  return host;
}

/** The claim card a chain's badge sits on. */
async function cardOf(chainName: string): Promise<HTMLElement> {
  const badge = await screen.findByText(chainName);
  const card = badge.closest("section");
  if (!(card instanceof HTMLElement)) throw new Error("no card");
  return card;
}

beforeEach(() => {
  authSession.reset({ isAuthenticated: false });
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("RewardsPage — one card per wallet per chain", () => {
  it("shows Solana prizes as available soon until the API serves Solana", async () => {
    signIn();
    stubApi([], [CARDS[0] as ClaimCard], [CHAINS[0] as ChainInfo]);
    renderPage();
    expect(await screen.findByText("Prizes on Solana")).toBeTruthy();
    expect(screen.getByText("Available soon")).toBeTruthy();
  });

  it("shows no available-soon row while the chains are still loading", async () => {
    signIn();
    stubApi();
    const answered = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        new URL(url).pathname === "/chains"
          ? new Promise(() => {})
          : answered(url),
      ),
    );
    renderPage();
    expect(await screen.findByText("No rewards yet")).toBeTruthy();
    expect(screen.queryByText("Prizes on Solana")).toBeNull();
  });

  it("drops the available-soon row once the API serves Solana", async () => {
    signIn();
    stubApi();
    renderPage();
    expect(await screen.findByText("Local Solana")).toBeTruthy();
    expect(screen.queryByText("Prizes on Solana")).toBeNull();
  });

  it("draws a card for each chain, badged with its name", async () => {
    signIn();
    stubApi();
    renderPage();
    expect(await screen.findByText("Local EVM")).toBeTruthy();
    expect(screen.getByText("Local Solana")).toBeTruthy();
    expect(screen.getByText("4.00 USDC")).toBeTruthy();
    expect(screen.getByText("7.00 USDC")).toBeTruthy();
  });

  it("hides Solana claim cards in a mini app host", async () => {
    signIn();
    authSession.host = new StubHostAdapter({
      kind: "farcaster",
      walletAddress: WALLET,
      solanaWalletAddress: SOL_WALLET,
      chainId: 31337,
    });
    stubApi();
    renderPage();
    expect(await screen.findByText("Local EVM")).toBeTruthy();
    expect(screen.queryByText("Local Solana")).toBeNull();
    expect(screen.queryByText("7.00 USDC")).toBeNull();
  });

  it("does not offer an unknown Base card in a mini app host", async () => {
    signIn();
    authSession.host = new StubHostAdapter({
      kind: "farcaster",
      walletAddress: WALLET,
      chainId: 31337,
    });
    const base = CARDS[0];
    if (!base) throw new Error("no Base fixture");
    stubApi(
      [],
      [{ ...base, wallet: "0x00000000000000000000000000000000000000bb" }],
    );
    renderPage();
    expect(await screen.findByText("4.00 USDC")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Claim all" })).toBeNull();
    expect(
      screen.getAllByText(/Open League.fun on the web/).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(/Claiming signs from that wallet/)).toBeNull();
  });

  it("pays the Solana card with one transaction from the Solana wallet", async () => {
    const host = signIn();
    stubApi();
    renderPage();
    const card = await cardOf("Local Solana");
    fireEvent.click(within(card).getByRole("button", { name: "Claim all" }));
    await waitFor(() => expect(host.sentSolanaTransactions).toHaveLength(1));
    expect(host.sentSolanaTransactions[0]?.from).toBe(SOL_WALLET);
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("pays the Base card's Merkle leaves with claimSettlements and no prompt", async () => {
    const host = signIn();
    stubApi();
    renderPage();
    const card = await cardOf("Local EVM");
    fireEvent.click(within(card).getByRole("button", { name: "Claim all" }));
    await waitFor(() => expect(host.sentTransactions).toHaveLength(1));
    const sent = host.sentTransactions[0];
    expect(
      decodeFunctionData({ abi: gatewayAbi, data: sent?.data ?? "0x" })
        .functionName,
    ).toBe("claimSettlements");
    expect(sent?.signing).toBe("auto");
  });

  it("shows only the chain the URL names, with no badge to tell apart", async () => {
    signIn();
    stubApi();
    renderPage(`/rewards?chain=${SOLANA_KEY}`);
    expect(await screen.findByText("7.00 USDC")).toBeTruthy();
    expect(screen.queryByText("4.00 USDC")).toBeNull();
    expect(screen.queryByText("Local Solana")).toBeNull();
  });
});

describe("RewardsPage — what a card pays", () => {
  it("names each league the card pays and its kind", async () => {
    signIn();
    stubApi();
    renderPage();
    const card = await cardOf("Local EVM");
    expect(within(card).getByText("Base Cup")).toBeTruthy();
    expect(within(card).getByText("Prize")).toBeTruthy();
    expect(within(card).getAllByText("4.00 USDC")).toHaveLength(1);
  });

  it("claims a second Solana wallet's card from the signed-in Solana wallet", async () => {
    const host = signIn();
    const solana = CARDS[1];
    if (!solana) throw new Error("no fixture");
    const other = SOL_OTHER;
    const items = solana.items.map((item) => ({
      ...item,
      instruction: solanaClaim(other),
    }));
    stubApi([], [{ ...solana, wallet: other, items }]);
    renderPage();
    const card = await cardOf("Local Solana");
    expect(within(card).getByText(/your signed-in wallet signs/)).toBeTruthy();
    fireEvent.click(within(card).getByRole("button"));
    await waitFor(() => expect(host.sentSolanaTransactions).toHaveLength(1));
    expect(host.sentSolanaTransactions[0]?.from).toBe(SOL_WALLET);
  });

  it("gives each line its amount when the card pays several", async () => {
    signIn();
    const [base] = CARDS;
    const prize = base?.items[0];
    if (!base || !prize) throw new Error("no fixture");
    stubApi(
      [],
      [
        {
          ...base,
          total: "6500000",
          items: [
            prize,
            {
              ...prize,
              league_id: "l9",
              league_name: "Gone",
              kind: "refund",
              index: 1,
              amount: "2500000",
            },
          ],
        },
      ],
    );
    renderPage();
    const card = await cardOf("Local EVM");
    expect(within(card).getByText("6.50 USDC")).toBeTruthy();
    expect(within(card).getByText("4.00 USDC")).toBeTruthy();
    expect(within(card).getByText("2.50 USDC")).toBeTruthy();
    expect(within(card).getByText("Refund")).toBeTruthy();
  });
});

describe("RewardsPage — history per chain", () => {
  const HISTORY = [
    {
      league_id: "l1",
      user_id: "did:privy:me",
      wallet_address: WALLET,
      amount_bps: 0,
      amount_usdt: "1000000",
      amount_usdt_decimal: "1.000000",
      claimed: true,
      claimed_at: "2026-09-20T10:00:00Z",
      claimed_tx_hash: HASH,
      chain: "eip155:31337",
      kind: "prize",
    },
    {
      league_id: "l2",
      user_id: "did:privy:me",
      wallet_address: SOL_WALLET,
      amount_bps: 0,
      amount_usdt: "2000000",
      amount_usdt_decimal: "2.000000",
      claimed: true,
      claimed_at: "2026-09-21T10:00:00Z",
      claimed_tx_hash: "5sig",
      chain: SOLANA_KEY,
      kind: "refund",
    },
  ];

  it("shows only the rows of the chain the URL names", async () => {
    signIn();
    stubApi(HISTORY);
    renderPage(`/rewards?chain=${SOLANA_KEY}`);
    expect(await screen.findByText("2.00 USDC")).toBeTruthy();
    expect(screen.queryByText("1.00 USDC")).toBeNull();
  });

  it("links each row's transaction on its own chain's explorer", async () => {
    signIn();
    stubApi(HISTORY);
    renderPage();
    await screen.findByText("2.00 USDC");
    const hrefs = screen
      .getAllByRole("link", { name: "Tx" })
      .map((link) => link.getAttribute("href"));
    expect(hrefs).toEqual([
      `https://explorer.test/eip155:31337/tx/${HASH}`,
      `https://explorer.test/${SOLANA_KEY}/tx/5sig`,
    ]);
  });

  it("lists two refunds a wallet holds in one league as two rows", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    signIn();
    const refund = HISTORY[1];
    if (!refund) throw new Error("no fixture");
    stubApi([
      { ...refund, leaf_index: 0 },
      {
        ...refund,
        amount_usdt: "3000000",
        claimed_tx_hash: "5two",
        leaf_index: 1,
      },
    ]);
    renderPage();
    expect(await screen.findByText("2.00 USDC")).toBeTruthy();
    expect(screen.getByText("3.00 USDC")).toBeTruthy();
    expect(
      errors.mock.calls.some((call) => String(call[0]).includes("same key")),
    ).toBe(false);
    errors.mockRestore();
  });

  it("badges a refund", async () => {
    signIn();
    stubApi(HISTORY);
    renderPage();
    await screen.findByText("2.00 USDC");
    expect(screen.getAllByText("Refund")).toHaveLength(1);
  });
});
