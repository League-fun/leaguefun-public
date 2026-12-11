import type { ChainInfo } from "@leaguefun/core";
import { Modal } from "@leaguefun/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_NETWORK, DepositModal, DepositPanel } from "./DepositPanel";

const WALLET = "0x00000000000000000000000000000000000000aa" as const;
const SOLANA_WALLET = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const SOLANA_MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const DID = "did:privy:player";
const BASE_CHAIN: ChainInfo = {
  key: "eip155:8453",
  name: "Base",
  encoding: "evm",
  deployment_id: "base",
  explorer_tx: "",
  explorer_address: "",
  payment_token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  token_decimals: 6,
  chain_id: 8453,
};
const SOLANA_CHAIN: ChainInfo = {
  key: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
  name: "Solana Devnet",
  encoding: "solana",
  deployment_id: "solana",
  explorer_tx: "",
  explorer_address: "",
  payment_token: SOLANA_MINT,
  token_decimals: 6,
};

const mock = vi.hoisted(() => ({
  cardEnabled: false,
  cardSolana: false,
  cardPending: false,
  savedCard: false,
  privyDeposits: true,
  auth: {} as Record<string, unknown>,
  depositFunds: vi.fn(),
  chains: [] as ChainInfo[],
  fixed: null as ChainInfo | null,
  copied: [] as (string | null)[],
}));

vi.mock("../env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../env")>();
  return {
    ...actual,
    env: {
      ...actual.env,
      chain: { ...actual.env.chain, id: 8453, name: "Base" },
      get privyDeposits() {
        return mock.privyDeposits;
      },
    },
  };
});
vi.mock("@leaguefun/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@leaguefun/core")>()),
  cardConfigQuery: () => ({
    queryKey: ["card-config"],
    queryFn: () =>
      mock.cardPending
        ? new Promise(() => {})
        : Promise.resolve({
            enabled: mock.cardEnabled,
            isTestnet: true,
            solana: mock.cardSolana,
          }),
  }),
  hasSavedCardAttempt: () => mock.savedCard,
}));
vi.mock("../host/AuthProvider", () => ({ useAuth: () => mock.auth }));
vi.mock("../hooks/useChains", () => ({
  useChains: () => mock.chains,
  useChainScope: () => ({
    fixed: mock.fixed,
    choices: mock.fixed ? [mock.fixed] : mock.chains,
    chains: mock.chains,
    multi: mock.chains.length > 1,
  }),
}));
vi.mock("../hooks/useCopyAddress", () => ({
  useCopyAddress: (address: string | null) => () => {
    mock.copied.push(address);
  },
}));
vi.mock("./CardPurchasePanel", () => ({
  CardPurchasePanel: () => <section aria-label="Buy USDC with card" />,
}));
vi.mock("./PayFromWalletPanel", () => ({
  PayFromWalletPanel: ({
    source,
    join,
  }: {
    source: `0x${string}`;
    join?: { shortfall: bigint; onPay: (from: `0x${string}`) => void };
  }) => (
    <section aria-label="Pay from your wallet">
      <p>{source}</p>
      {join ? (
        <button type="button" onClick={() => join.onPay(source)}>
          {`Pay ${join.shortfall}`}
        </button>
      ) : (
        <p>Amount form</p>
      )}
    </section>
  ),
}));

vi.mock("./SolanaPayFromWalletPanel", () => ({
  SolanaPayFromWalletPanel: ({ source }: { source: string }) => (
    <section aria-label="Pay from your Solana wallet">
      <p>{source}</p>
    </section>
  ),
}));

const BROUGHT = "0x00000000000000000000000000000000000000bb" as const;

/** A web session with MetaMask linked and connected. */
function bringWallet(connected = true) {
  mock.auth.linkedExternalWallets = [{ address: BROUGHT, connected }];
  mock.auth.host = { kind: "web", signTypedData: vi.fn() };
}

function signIn(kind: "web" | "farcaster" = "web") {
  mock.auth = {
    ready: true,
    isAuthenticated: true,
    did: DID,
    walletAddress: WALLET,
    solanaWalletAddress: SOLANA_WALLET,
    host: { kind },
    embeddedWallets: [{ address: WALLET, walletIndex: 0, connected: true }],
    depositFunds: mock.depositFunds,
  };
}

function renderPanel(props: Partial<Parameters<typeof DepositPanel>[0]> = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  render(
    <QueryClientProvider client={client}>
      <DepositPanel walletAddress={WALLET} onCopy={() => {}} {...props} />
    </QueryClientProvider>,
  );
  return { invalidate };
}

/** Step one: Base is the network that takes deposits today. */
function pickBase() {
  fireEvent.click(screen.getByRole("button", { name: "Base" }));
}

/** The method list, past the network step. */
function renderMenu(props: Partial<Parameters<typeof DepositPanel>[0]> = {}) {
  const rendered = renderPanel(props);
  pickBase();
  return rendered;
}

beforeEach(() => {
  mock.cardEnabled = false;
  mock.cardSolana = false;
  mock.cardPending = false;
  mock.savedCard = false;
  mock.privyDeposits = true;
  mock.depositFunds.mockReset();
  mock.chains = [BASE_CHAIN, SOLANA_CHAIN];
  mock.fixed = null;
  mock.copied = [];
  signIn();
});
afterEach(cleanup);

describe("the chooser", () => {
  it("starts on the network step, Solana first, and offers both", () => {
    renderPanel();
    const group = screen.getByRole("group", { name: "Choose a network" });
    const tiles = Array.from(group.querySelectorAll("button"));
    expect(tiles.map((tile) => tile.dataset.network)).toEqual([
      "solana",
      "base",
    ]);
    const base = screen.getByRole("button", { name: "Base" });
    const solana = screen.getByRole("button", { name: "Solana" });
    expect(base.querySelector('[data-chain-logo="base"]')).toBeTruthy();
    expect(solana.querySelector('[data-chain-logo="solana"]')).toBeTruthy();
    expect(solana.getAttribute("aria-disabled")).toBe("false");
    expect(solana.textContent).not.toContain("Available soon");
  });

  it("shows Solana as available soon on a box with no Solana chain", () => {
    mock.chains = [BASE_CHAIN];
    renderPanel();
    const solana = screen.getByRole("button", { name: /^Solana/ });
    expect(solana.getAttribute("aria-disabled")).toBe("true");
    // A pill on the tile, not grey text beside it.
    expect(solana.textContent).toContain("Available soon");

    fireEvent.click(solana);
    expect(
      screen.getByRole("group", { name: "Choose a network" }),
    ).toBeTruthy();
  });

  it("receives on Solana at the Solana wallet, naming the cluster and the mint", () => {
    mock.cardEnabled = true;
    bringWallet();
    const onCopy = vi.fn();
    renderPanel({ onCopy });
    fireEvent.click(screen.getByRole("button", { name: "Solana" }));

    expect(screen.getByText("USDC on Solana")).toBeTruthy();
    expect(screen.getByText(SOLANA_WALLET)).toBeTruthy();
    expect(screen.queryByText(WALLET)).toBeNull();
    expect(screen.getByText(SOLANA_MINT)).toBeTruthy();
    expect(
      screen.getByText("League.fun only supports USDC on Solana Devnet"),
    ).toBeTruthy();
    // Card, bridge and pay from your wallet each deliver on Base.
    expect(screen.queryByRole("button", { name: /^Card/ })).toBeNull();
    expect(
      screen.queryByRole("button", { name: /^Pay from your wallet/ }),
    ).toBeNull();

    // The caller's copy action holds the Base address.
    fireEvent.click(screen.getByRole("button", { name: "Copy address" }));
    expect(mock.copied).toEqual([SOLANA_WALLET]);
    expect(onCopy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Back to networks" }));
    fireEvent.click(screen.getByRole("button", { name: "Base" }));
    expect(screen.getByText("Deposit on Base")).toBeTruthy();
  });

  it("says the Solana wallet is being set up when it has no address yet", () => {
    mock.auth.solanaWalletAddress = null;
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Solana" }));
    expect(screen.getByRole("status").textContent).toMatch(
      /Solana wallet is still being set up/,
    );
  });

  it("offers only Solana on a page the URL fixes to Solana", () => {
    mock.fixed = SOLANA_CHAIN;
    renderPanel();
    expect(screen.getByRole("button", { name: "Solana" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Base" })).toBeNull();
  });

  it("names the mint when it opens on a Solana address", () => {
    renderPanel({ walletAddress: SOLANA_WALLET, chainName: "Solana Devnet" });
    expect(screen.getByText(SOLANA_WALLET)).toBeTruthy();
    expect(screen.getByText(SOLANA_MINT)).toBeTruthy();
    expect(
      screen.queryByRole("group", { name: "Choose a network" }),
    ).toBeNull();
  });

  it("shows one step at a time and goes back one step at a time", async () => {
    mock.cardEnabled = true;
    renderPanel();
    pickBase();
    await screen.findByRole("button", { name: /^Card/ });
    expect(screen.getByText("Deposit on Base")).toBeTruthy();
    expect(screen.queryByText(WALLET)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^USDC on Base/ }));
    expect(screen.getByText(WALLET)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Card/ })).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Back to deposit options" }),
    );
    expect(screen.queryByText(WALLET)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Card/ }));
    expect(
      screen.getByRole("region", { name: "Buy USDC with card" }),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Back to deposit options" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Back to networks" }));
    expect(
      screen.getByRole("group", { name: "Choose a network" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Back/ })).toBeNull();
  });

  it("skips the network step when the league fixes the network", () => {
    renderPanel({ network: APP_NETWORK });
    expect(
      screen.queryByRole("group", { name: "Choose a network" }),
    ).toBeNull();
    expect(screen.getByText("Deposit on Base")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^USDC on Base/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Back/ })).toBeNull();
  });

  it("waits for the card answer before it collapses to one method", () => {
    mock.privyDeposits = false;
    mock.cardPending = true;
    renderPanel();
    pickBase();
    expect(screen.getByRole("button", { name: /^USDC on Base/ })).toBeTruthy();
    expect(screen.queryByText(WALLET)).toBeNull();
  });

  it("shows the only method directly, and goes back to the networks", async () => {
    mock.privyDeposits = false;
    renderPanel();
    pickBase();
    expect(await screen.findByText(WALLET)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Back to deposit options" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to networks" }));
    expect(
      screen.getByRole("group", { name: "Choose a network" }),
    ).toBeTruthy();
  });

  it("opens on the card when this browser saved a card attempt", () => {
    mock.savedCard = true;
    renderPanel();
    expect(
      screen.getByRole("region", { name: "Buy USDC with card" }),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Back to deposit options" }),
    );
    expect(
      screen.getByRole("button", { name: "Back to networks" }),
    ).toBeTruthy();
  });

  it("opens a saved card attempt in the join sheet, with no network step", () => {
    mock.savedCard = true;
    mock.cardEnabled = true;
    renderPanel({ network: APP_NETWORK });
    expect(
      screen.getByRole("region", { name: "Buy USDC with card" }),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Back to deposit options" }),
    );
    expect(screen.queryByRole("button", { name: /^Back/ })).toBeNull();
  });
});

describe("the card on Solana", () => {
  it("offers it on the Solana tile when the API sells the pair", async () => {
    mock.cardEnabled = true;
    mock.cardSolana = true;
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Solana" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Card/ }));
    expect(
      screen.getByRole("region", { name: "Buy USDC with card" }),
    ).toBeTruthy();
  });

  it("keeps the Solana tile on receive while the API does not sell the pair", async () => {
    mock.cardEnabled = true;
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Solana" }));
    expect(await screen.findByText(SOLANA_WALLET)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Card/ })).toBeNull();
  });

  it("offers it from a Solana address, as a Solana league's join sheet does", async () => {
    mock.cardEnabled = true;
    mock.cardSolana = true;
    renderPanel({ walletAddress: SOLANA_WALLET });
    expect(await screen.findByRole("button", { name: /^Card/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^USDC on Solana/ }));
    expect(screen.getByText(SOLANA_WALLET)).toBeTruthy();
  });

  it("never offers it for a Solana wallet that is not the session's", async () => {
    mock.cardEnabled = true;
    mock.cardSolana = true;
    renderPanel({
      walletAddress: "So11111111111111111111111111111111111111112",
    });
    expect(
      await screen.findByText("So11111111111111111111111111111111111111112"),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Card/ })).toBeNull();
  });

  it("resumes a saved purchase on a Solana address", async () => {
    mock.savedCard = true;
    renderPanel({ walletAddress: SOLANA_WALLET });
    expect(
      await screen.findByRole("region", { name: "Buy USDC with card" }),
    ).toBeTruthy();
  });
});

describe("the deposit dialog on a page fixed to one chain", () => {
  function renderModal() {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <DepositModal
          open
          onClose={() => {}}
          walletAddress={WALLET}
          onCopy={() => {}}
        />
      </QueryClientProvider>,
    );
  }

  it("opens on the Solana wallet when the URL fixes Solana", () => {
    mock.fixed = SOLANA_CHAIN;
    renderModal();
    expect(
      screen.queryByRole("group", { name: "Choose a network" }),
    ).toBeNull();
    expect(screen.getByText(SOLANA_WALLET)).toBeTruthy();
    expect(screen.getByText(SOLANA_MINT)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Copy address" }));
    expect(mock.copied).toEqual([SOLANA_WALLET]);
  });

  it("opens on the Base methods when the URL fixes Base", () => {
    mock.fixed = BASE_CHAIN;
    renderModal();
    expect(
      screen.queryByRole("group", { name: "Choose a network" }),
    ).toBeNull();
    expect(screen.getByText("Deposit on Base")).toBeTruthy();
  });

  it("starts on the network step when the URL fixes no chain", () => {
    renderModal();
    expect(
      screen.getByRole("group", { name: "Choose a network" }),
    ).toBeTruthy();
  });
});

describe("from another network or token", () => {
  const tile = () =>
    screen.queryByRole("button", { name: /^From another network or token/ });

  it("is hidden when the flag is off", () => {
    mock.privyDeposits = false;
    renderMenu();
    expect(tile()).toBeNull();
  });

  it("is hidden for a wallet Privy did not create", () => {
    signIn();
    mock.auth.embeddedWallets = [];
    renderMenu();
    expect(tile()).toBeNull();
  });

  it("is hidden in the Farcaster mini app", () => {
    signIn("farcaster");
    renderMenu();
    expect(tile()).toBeNull();
  });

  it("asks Privy for USDC to this wallet and refreshes the balance", async () => {
    mock.depositFunds.mockResolvedValue("completed");
    const { invalidate } = renderMenu();
    fireEvent.click(tile() as HTMLElement);

    expect(await screen.findByRole("status")).toHaveProperty(
      "textContent",
      "USDC arrived in your wallet.",
    );
    const [request] = mock.depositFunds.mock.calls[0] ?? [];
    expect(request.destination).toMatchObject({
      chain: "eip155:8453",
      wallet: WALLET,
    });
    expect("fiat" in request).toBe(false);
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["chain", "usdc-balance", WALLET],
    });
  });

  it("never reads a sent transfer as an outage", async () => {
    mock.depositFunds.mockRejectedValue(new Error("TIMEOUT_ORDER_COMPLETION"));
    renderMenu();
    fireEvent.click(tile() as HTMLElement);
    expect((await screen.findByRole("status")).textContent).toMatch(
      /Do not send it again/,
    );
  });

  it("says nothing when the player closes Privy's modal", async () => {
    mock.depositFunds.mockRejectedValue(new Error("USER_EXITED"));
    renderMenu();
    fireEvent.click(tile() as HTMLElement);
    await waitFor(() => expect(tile()?.hasAttribute("disabled")).toBe(false));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("gives the keyboard to Privy's modal while it is open", async () => {
    let finish: (value: string) => void = () => {};
    mock.depositFunds.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const onClose = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Modal open onClose={onClose} title="Deposit">
          <DepositPanel walletAddress={WALLET} onCopy={() => {}} />
        </Modal>
      </QueryClientProvider>,
    );
    pickBase();
    fireEvent.click(tile() as HTMLElement);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    finish("address_shown");
    await screen.findByRole("status");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("names no Solana token", () => {
    renderMenu();
    expect(tile()?.textContent).not.toMatch(/SOL\b/);
  });
});

describe("pay from your wallet", () => {
  const tile = () =>
    screen.queryByRole("button", { name: /^Pay from your wallet/ });
  const tileNames = () =>
    screen
      .getAllByRole("button")
      .map((button) => button.textContent ?? "")
      .filter((name) => !name.includes("Back to"));

  it("is hidden without a linked wallet", () => {
    renderMenu();
    expect(tile()).toBeNull();
  });

  it("is hidden while the linked wallet is not connected", () => {
    bringWallet(false);
    renderMenu();
    expect(tile()).toBeNull();
  });

  it("is hidden when the host cannot sign typed data", () => {
    bringWallet();
    mock.auth.host = { kind: "web" };
    renderMenu();
    expect(tile()).toBeNull();
  });

  it("is hidden for a wallet other than the session wallet", () => {
    bringWallet();
    mock.auth.walletAddress = BROUGHT;
    renderMenu();
    expect(tile()).toBeNull();
  });

  it("comes after USDC on Base outside a join", () => {
    bringWallet();
    renderMenu();
    const names = tileNames();
    expect(names[0]).toMatch(/^USDC on Base/);
    expect(names[1]).toMatch(/^Pay from your wallet/);
  });

  it("asks for an amount outside a join", () => {
    bringWallet();
    renderMenu();
    fireEvent.click(tile() as HTMLElement);
    expect(screen.getByText(BROUGHT)).toBeTruthy();
    expect(screen.getByText("Amount form")).toBeTruthy();
  });

  it("comes first in a join and pays the shortfall from the brought wallet", () => {
    bringWallet();
    const onPay = vi.fn();
    renderPanel({
      network: APP_NETWORK,
      join: { shortfall: 3_000_000n, onPay },
    });
    expect(tileNames()[0]).toMatch(/^Pay from your wallet/);
    fireEvent.click(tile() as HTMLElement);
    fireEvent.click(screen.getByRole("button", { name: "Pay 3000000" }));
    expect(onPay).toHaveBeenCalledWith(BROUGHT);
  });
});

describe("pay from your wallet on Solana", () => {
  const SEEKER = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

  function bringSolanaWallet(connected = true) {
    mock.auth.linkedSolanaWallets = [{ address: SEEKER, connected }];
  }

  it("offers the brought Solana wallet on a Solana address, with the SOL fee", () => {
    bringSolanaWallet();
    renderPanel({ walletAddress: SOLANA_WALLET });
    const tile = screen.getByRole("button", { name: /^Pay from your wallet/ });
    expect(tile.textContent).toContain("fee in SOL");
    expect(tile.textContent).not.toContain("no network fee");
    fireEvent.click(tile);
    const panel = screen.getByRole("region", {
      name: "Pay from your Solana wallet",
    });
    expect(panel.textContent).toContain(SEEKER);
  });

  it("offers it after picking Solana in the Base dialog, never the Base panel", () => {
    bringSolanaWallet();
    bringWallet();
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Solana" }));
    fireEvent.click(
      screen.getByRole("button", { name: /^Pay from your wallet/ }),
    );
    expect(
      screen.getByRole("region", { name: "Pay from your Solana wallet" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("region", { name: "Pay from your wallet" }),
    ).toBeNull();
  });

  it("hides it in a Solana join and for a wallet that is not connected", () => {
    bringSolanaWallet();
    renderPanel({ walletAddress: SOLANA_WALLET, inJoin: true });
    expect(
      screen.queryByRole("button", { name: /^Pay from your wallet/ }),
    ).toBeNull();
    cleanup();
    bringSolanaWallet(false);
    renderPanel({ walletAddress: SOLANA_WALLET });
    expect(
      screen.queryByRole("button", { name: /^Pay from your wallet/ }),
    ).toBeNull();
  });

  it("hides it on a Solana address when no Solana chain is known", () => {
    bringSolanaWallet();
    mock.chains = [BASE_CHAIN];
    renderPanel({ walletAddress: SOLANA_WALLET });
    expect(
      screen.queryByRole("button", { name: /^Pay from your wallet/ }),
    ).toBeNull();
  });
});
