import { decodeFunctionData } from "viem";
import { describe, expect, it, vi } from "vitest";
import type { ClaimCard, ClaimItem } from "./api/types.ts";
import { gatewayAbi } from "./chain/abis.ts";
import type { ChainInfo } from "./chain/chains.ts";
import type { ChainReader } from "./chain/reads.ts";
import { associatedTokenAccount, type SolanaRpc } from "./chain/solana.ts";
import {
  TEST_PROGRAM,
  testClaimInstruction,
  testTransferInstruction,
} from "./chain/solanaInstructionsForTests.ts";
import {
  buildClaimCards,
  type ChainClaimCard,
  claimCardLines,
  runChainClaim,
  runSolanaReferralClaim,
} from "./chainClaims.ts";
import { ClaimError } from "./claim.ts";
import { HostTxError, StubHostAdapter } from "./host/HostAdapter.ts";
import { WebHostAdapter } from "./host/WebHostAdapter.ts";

const GATEWAY = "0xA51c1fc2f0D1a1b8494Ed1FE312d7C3a78Ed91C0" as const;
const WALLET = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const OTHER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as const;
const SOL_WALLET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const SOL_OTHER = "7EYnhQoR9YM3N7UoaKRoA44Uy8JeaZV3qyouov87awMs";
const SOL_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOLANA_KEY = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const HASH = `0x${"ab".repeat(32)}`;

const BASE: ChainInfo = {
  key: "eip155:31337",
  name: "Local EVM",
  encoding: "evm",
  deployment_id: "lfd1_base",
  explorer_tx: "",
  explorer_address: "",
  payment_token: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  token_decimals: 6,
};
const SOLANA: ChainInfo = {
  key: SOLANA_KEY,
  name: "Local Solana",
  encoding: "solana",
  deployment_id: "lfd1_solana",
  explorer_tx: "",
  explorer_address: "",
  payment_token: SOL_MINT,
  token_decimals: 6,
  lookup_tables: ["Table"],
  program: TEST_PROGRAM,
};
const CHAINS = [BASE, SOLANA];

const prizeItem: ClaimItem = {
  league_id: "l1",
  league_name: "Cup",
  kind: "prize",
  index: 1,
  amount: "4000000",
  proof: [HASH],
  contract_league_id: "3",
};
const refundItem: ClaimItem = {
  league_id: "l2",
  league_name: "Cancelled",
  kind: "refund",
  index: 0,
  amount: "4750000",
  proof: [],
  contract_league_id: "4",
};

const DESTINATION = new Map([
  [SOL_WALLET, await associatedTokenAccount(SOL_WALLET, SOL_MINT)],
  [SOL_OTHER, await associatedTokenAccount(SOL_OTHER, SOL_MINT)],
]);

/** A leaf whose claim_settlement names `page-<tag>` as its claim page. */
function solanaItem(
  tag: string,
  kind: "prize" | "refund" = "prize",
  index = 0,
  wallet = SOL_WALLET,
): ClaimItem {
  return {
    league_id: tag,
    league_name: tag,
    kind,
    index,
    amount: "1000000",
    proof: [],
    instruction: testClaimInstruction({
      wallet,
      destination: DESTINATION.get(wallet) ?? "",
      mint: SOL_MINT,
      index,
      amount: 1_000_000n,
      page: `page-${tag}`,
    }),
    claim_page: `page-${tag}`,
  };
}

/** The claim page each sent instruction names. */
const pagesOf = (instructions: { accounts: { pubkey: string }[] }[] = []) =>
  instructions.map((ix) => ix.accounts[4]?.pubkey);

function reader(claimed: Set<string> = new Set(), legacy = 0n): ChainReader {
  return {
    readContract: ({ functionName, args }) => {
      if (functionName === "isSettlementClaimed") {
        const [league, index] = args as [bigint, bigint];
        return Promise.resolve(claimed.has(`${league}:${index}`));
      }
      if (functionName === "getClaimable") return Promise.resolve(legacy);
      if (functionName === "paused") return Promise.resolve(false);
      return Promise.reject(new Error(`unexpected read ${functionName}`));
    },
    getBlock: () => Promise.resolve({ number: 0n, timestamp: 0n }),
    getTransactionReceipt: () => Promise.resolve({ status: "success" }),
    getChainId: () => Promise.resolve(31337),
    getCode: () => Promise.resolve("0x1"),
    getBalance: () => Promise.resolve(0n),
    getGasPrice: () => Promise.resolve(1n),
  };
}

const BASE64 =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function toBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const chunk =
      ((bytes[i] ?? 0) << 16) |
      ((bytes[i + 1] ?? 0) << 8) |
      (bytes[i + 2] ?? 0);
    for (let j = 0; j < 4; j += 1) {
      out +=
        i * 8 + j * 6 < bytes.length * 8
          ? BASE64[(chunk >> (18 - j * 6)) & 63]
          : "=";
    }
  }
  return out;
}

/** Claim pages: `paid` maps a page to the indexes its bitmap marks. */
function solanaRpc(paid: Record<string, number[]> = {}): SolanaRpc {
  return {
    call: (method, params) => {
      expect(method).toBe("getMultipleAccounts");
      const pages = params[0] as string[];
      return Promise.resolve({
        value: pages.map((page) => {
          const indexes = paid[page];
          if (!indexes) return null;
          const data = new Uint8Array(8 + 1 + 32 + 8 + 1024 + 1);
          for (const index of indexes) {
            const at = 49 + Math.floor((index % 8192) / 8);
            data[at] = (data[at] ?? 0) | (1 << (index % 8));
          }
          return { data: [toBase64(data), "base64"] };
        }),
      });
    },
  };
}

function card(overrides: Partial<ChainClaimCard>): ChainClaimCard {
  return {
    chain: BASE.key,
    chainName: BASE.name,
    encoding: "evm",
    wallet: WALLET,
    legacy: 0n,
    items: [],
    total: 0n,
    ...overrides,
  };
}

describe("buildClaimCards", () => {
  const apiCards: ClaimCard[] = [
    {
      chain: SOLANA_KEY,
      chain_name: "Local Solana",
      deployment_id: "lfd1_solana",
      encoding: "solana",
      wallet: SOL_WALLET,
      total: "1000000",
      items: [solanaItem("a")],
    },
    {
      chain: BASE.key,
      chain_name: BASE.name,
      deployment_id: "lfd1_base",
      encoding: "evm",
      wallet: WALLET.toLowerCase(),
      total: "4000000",
      items: [prizeItem],
    },
    {
      chain: BASE.key,
      chain_name: BASE.name,
      deployment_id: "lfd1_base",
      encoding: "evm",
      wallet: OTHER,
      total: "0",
      items: [],
    },
  ];

  it("joins a legacy balance to its wallet's Base card, Base first", () => {
    const cards = buildClaimCards({
      chains: CHAINS,
      cards: apiCards,
      legacy: [{ player: WALLET, amount: 2_000_000n }],
    });
    expect(cards.map((c) => c.chain)).toEqual([BASE.key, SOLANA_KEY]);
    expect(cards[0]).toMatchObject({ legacy: 2_000_000n, total: 6_000_000n });
    expect(cards[1]?.total).toBe(1_000_000n);
  });

  it("gives a legacy-only wallet a card of its own and puts the session's wallet first", () => {
    const cards = buildClaimCards({
      chains: CHAINS,
      cards: [],
      legacy: [
        { player: OTHER, amount: 1n },
        { player: WALLET, amount: 5n },
        { player: "0x0000000000000000000000000000000000000009", amount: 0n },
      ],
      activeWallets: [WALLET],
    });
    expect(cards.map((c) => c.wallet)).toEqual([WALLET, OTHER]);
  });

  it("lists what the card pays, one line per league and one for earlier prizes", () => {
    const [card] = buildClaimCards({
      chains: CHAINS,
      cards: [
        {
          chain: BASE.key,
          chain_name: BASE.name,
          deployment_id: "lfd1_base",
          encoding: "evm",
          wallet: WALLET,
          total: "8750000",
          items: [prizeItem, refundItem],
        },
      ],
      legacy: [{ player: WALLET, amount: 2_000_000n }],
    });
    if (!card) throw new Error("no card");
    expect(claimCardLines(card)).toEqual([
      {
        leagueId: "l1",
        leagueName: "Cup",
        kind: "prize",
        amount: 4_000_000n,
        leafIndex: 1,
      },
      {
        leagueId: "l2",
        leagueName: "Cancelled",
        kind: "refund",
        amount: 4_750_000n,
        leafIndex: 0,
      },
      {
        leagueId: null,
        leagueName: "Earlier prizes",
        kind: "prize",
        amount: 2_000_000n,
        leafIndex: null,
      },
    ]);
  });

  it("draws nothing without data, and nothing legacy without a Base chain", () => {
    expect(
      buildClaimCards({
        chains: undefined,
        cards: undefined,
        legacy: undefined,
      }),
    ).toEqual([]);
    expect(
      buildClaimCards({
        chains: [SOLANA],
        cards: [],
        legacy: [{ player: WALLET, amount: 5n }],
      }),
    ).toEqual([]);
  });

  it("keeps a legacy balance claimable before the chain list answers", () => {
    const cards = buildClaimCards({
      chains: undefined,
      cards: [],
      legacy: [{ player: WALLET, amount: 5n }],
      base: { key: "eip155:8453", name: "Base" },
    });
    expect(cards).toEqual([
      expect.objectContaining({ chain: "eip155:8453", chainName: "Base" }),
    ]);
  });

  it("orders an unknown chain last", () => {
    const cards = buildClaimCards({
      chains: [BASE],
      cards: apiCards.slice(0, 2),
      legacy: [],
    });
    expect(cards.map((c) => c.chain)).toEqual([BASE.key, SOLANA_KEY]);
  });
});

describe("runChainClaim — Base", () => {
  const deps = (host: StubHostAdapter, chain = reader()) => ({
    host,
    chain,
    gatewayAddress: GATEWAY,
    chainId: 31337,
  });

  function webHost(linked: boolean) {
    const sendTransaction = vi.fn().mockResolvedValue({ hash: HASH });
    const ensureExternalChain = vi.fn().mockResolvedValue(undefined);
    const host = new WebHostAdapter({
      bridge: {
        ready: true,
        authenticated: true,
        did: "did:privy:test",
        walletAddress: WALLET,
        canSponsor: true,
        embeddedWallets: [{ address: WALLET, walletIndex: 0, connected: true }],
        linkedExternalWallets: linked
          ? [{ address: OTHER, connected: true }]
          : [],
        ensureExternalChain,
        login: () => Promise.resolve(),
        logout: () => Promise.resolve(),
        getAccessToken: () => Promise.resolve("token"),
        sendTransaction,
      },
      receipts: {
        waitForTransactionReceipt: () =>
          Promise.resolve({ status: "success" as const }),
      },
      chainId: 31337,
    });
    return { host, sendTransaction, ensureExternalChain };
  }

  it("lets an exact linked external wallet sign its Merkle claim", async () => {
    const { host, sendTransaction, ensureExternalChain } = webHost(true);
    await runChainClaim(card({ wallet: OTHER, items: [prizeItem] }), {
      host,
      chain: reader(),
      gatewayAddress: GATEWAY,
      chainId: 31337,
    });
    expect(ensureExternalChain).toHaveBeenCalledWith(OTHER, 31337);
    expect(sendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ address: OTHER, sponsor: false }),
    );
  });

  it("refuses a Merkle claim from an unknown wallet", async () => {
    const { host, sendTransaction } = webHost(false);
    await expect(
      runChainClaim(card({ wallet: OTHER, items: [prizeItem] }), {
        host,
        chain: reader(),
        gatewayAddress: GATEWAY,
        chainId: 31337,
      }),
    ).rejects.toMatchObject({ kind: "unavailable" });
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("claims the legacy balance, then every unpaid leaf in one call, with no prompt", async () => {
    const host = new StubHostAdapter({ walletAddress: WALLET, chainId: 31337 });
    const steps: string[] = [];
    const result = await runChainClaim(
      card({ legacy: 1_000_000n, items: [prizeItem, refundItem] }),
      { ...deps(host, reader(new Set(), 1_000_000n)), chains: CHAINS },
      (step) => steps.push(step),
    );
    expect(result.amount).toBe(1_000_000n + 4_000_000n + 4_750_000n);
    expect(result.transactions).toHaveLength(2);
    const [legacy, batch] = host.sentTransactions.map((tx) =>
      decodeFunctionData({ abi: gatewayAbi, data: tx.data ?? "0x" }),
    );
    expect(legacy?.functionName).toBe("claim");
    expect(batch?.functionName).toBe("claimSettlements");
    expect(batch?.args).toEqual([
      [
        {
          leagueId: 3n,
          index: 1n,
          account: WALLET,
          amount: 4_000_000n,
          proof: [HASH],
        },
        {
          leagueId: 4n,
          index: 0n,
          account: WALLET,
          amount: 4_750_000n,
          proof: [],
        },
      ],
    ]);
    expect(host.sentTransactions[1]?.signing).toBe("auto");
    expect(host.sentTransactions[1]?.from).toBe(WALLET);
    expect(steps).toEqual(["preflight", "send", "send", "done"]);
  });

  it("leaves out a leaf the Gateway already paid", async () => {
    const host = new StubHostAdapter({ walletAddress: WALLET });
    const result = await runChainClaim(
      card({ items: [prizeItem, refundItem] }),
      deps(host, reader(new Set(["3:1"]))),
    );
    expect(result.amount).toBe(4_750_000n);
    expect(host.sentTransactions).toHaveLength(1);
    expect(host.sentTransactions[0]?.intent?.description).toContain(
      "your refund",
    );
  });

  it("sends nothing and reports no receipt when every leaf is paid", async () => {
    const host = new StubHostAdapter({ walletAddress: WALLET });
    const steps: string[] = [];
    await expect(
      runChainClaim(
        card({ items: [prizeItem] }),
        deps(host, reader(new Set(["3:1"]))),
        (step) => steps.push(step),
      ),
    ).rejects.toMatchObject({ kind: "already_paid", retryable: false });
    expect(host.sentTransactions).toHaveLength(0);
    expect(steps).not.toContain("done");
  });

  it("reports a drained legacy balance and paid leaves as already paid", async () => {
    const host = new StubHostAdapter({ walletAddress: WALLET });
    await expect(
      runChainClaim(
        card({ legacy: 1n, items: [prizeItem] }),
        deps(host, reader(new Set(["3:1"]), 0n)),
      ),
    ).rejects.toMatchObject({ kind: "already_paid" });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("surfaces every failed send as retryable, a revert included", async () => {
    const host = new StubHostAdapter({ walletAddress: WALLET });
    host.nextTxError = new Error("execution reverted: AlreadyClaimed()");
    const failure = await runChainClaim(
      card({ items: [prizeItem] }),
      deps(host),
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ClaimError);
    expect(failure).toMatchObject({ retryable: true });
  });

  it("marks a send the host says may have gone out, though it stays retryable", async () => {
    // An RPC error after the broadcast: kind "unknown", with a hash. The
    // in-flight guard holds the wallet on `mayHaveBroadcast`.
    const host = new StubHostAdapter({ walletAddress: WALLET });
    host.nextTxError = new HostTxError("unknown", "HTTP request failed", {
      hash: `0x${"a".repeat(64)}`,
    });
    const failure = await runChainClaim(
      card({ items: [prizeItem] }),
      deps(host),
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({ retryable: true, mayHaveBroadcast: true });
  });

  it("does not mark a send the player rejected", async () => {
    const host = new StubHostAdapter({ walletAddress: WALLET });
    host.nextTxError = new HostTxError("rejected", "User rejected");
    const failure = await runChainClaim(
      card({ items: [prizeItem] }),
      deps(host),
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({ mayHaveBroadcast: false });
  });

  it("treats a legacy balance someone else drained as nothing to add", async () => {
    const host = new StubHostAdapter({ walletAddress: WALLET });
    const result = await runChainClaim(
      card({ legacy: 1n, items: [prizeItem] }),
      deps(host, reader(new Set(), 0n)),
    );
    expect(result.amount).toBe(4_000_000n);
  });

  it("refuses without a configured Gateway", async () => {
    const host = new StubHostAdapter({ walletAddress: WALLET });
    await expect(
      runChainClaim(card({ items: [prizeItem] }), { host, chainId: 1 }),
    ).rejects.toMatchObject({ kind: "unavailable" });
    await expect(
      runChainClaim(card({ legacy: 1n }), { host, chainId: 1 }),
    ).rejects.toMatchObject({ kind: "unavailable" });
  });
});

describe("runChainClaim — Solana", () => {
  const solanaCard = (items: ClaimItem[]) =>
    card({
      chain: SOLANA_KEY,
      chainName: "Local Solana",
      encoding: "solana",
      wallet: SOL_WALLET,
      items,
    });

  it("packs every unpaid leaf into as few transactions as fit", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    const result = await runChainClaim(
      solanaCard([solanaItem("a"), solanaItem("b", "refund")]),
      {
        host,
        chainId: 1,
        chains: CHAINS,
        solanaRpc: solanaRpc(),
      },
    );
    expect(host.sentSolanaTransactions).toHaveLength(1);
    const sent = host.sentSolanaTransactions[0];
    expect(pagesOf(sent?.instructions)).toEqual(["page-a", "page-b"]);
    expect(sent?.lookupTables).toEqual(["Table"]);
    expect(sent?.deploymentId).toBe("lfd1_solana");
    expect(sent?.signing).toBe("auto");
    expect(result.amount).toBe(2_000_000n);
  });

  it("sends from the session wallet and pays the leaf's wallet", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    const other = SOL_OTHER;
    await runChainClaim(
      card({
        chain: SOLANA_KEY,
        chainName: "Local Solana",
        encoding: "solana",
        wallet: other,
        items: [solanaItem("a", "prize", 0, other)],
      }),
      {
        host,
        chainId: 1,
        chains: CHAINS,
        solanaRpc: solanaRpc(),
      },
    );
    const sent = host.sentSolanaTransactions[0];
    expect(sent?.from).toBe(SOL_WALLET);
    expect(sent?.intent?.description).toContain(other.slice(0, 6));
  });

  it("refuses without a session Solana wallet", async () => {
    const host = new StubHostAdapter({});
    await expect(
      runChainClaim(solanaCard([solanaItem("a")]), {
        host,
        chainId: 1,
        solanaRpc: solanaRpc(),
      }),
    ).rejects.toMatchObject({
      kind: "unavailable",
      message: "Sign in with your Solana wallet to claim.",
    });
    expect(host.sentSolanaTransactions).toHaveLength(0);
  });

  it("leaves out a leaf its claim page marks as paid", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    const result = await runChainClaim(
      solanaCard([
        solanaItem("a", "prize", 8195),
        solanaItem("b", "refund", 3),
        solanaItem("c", "refund", 4),
        solanaItem("d", "refund", 5),
      ]),
      {
        host,
        chainId: 1,
        chains: CHAINS,
        solanaRpc: solanaRpc({ "page-a": [3], "page-b": [3], "page-c": [5] }),
      },
    );
    expect(pagesOf(host.sentSolanaTransactions[0]?.instructions)).toEqual([
      "page-c",
      "page-d",
    ]);
    expect(result.amount).toBe(2_000_000n);
  });

  it("reads the page the API names, and sends a leaf whose page it does not name", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    const named = { ...solanaItem("a"), claim_page: "page-elsewhere" };
    const { claim_page: _absent, ...unnamed } = solanaItem("b");
    const result = await runChainClaim(solanaCard([named, unnamed]), {
      host,
      chainId: 1,
      chains: CHAINS,
      // page-a would mark leaf 0 of "a" as paid; the API names another page.
      solanaRpc: solanaRpc({ "page-a": [0], "page-b": [0] }),
    });
    expect(pagesOf(host.sentSolanaTransactions[0]?.instructions)).toEqual([
      "page-a",
      "page-b",
    ]);
    expect(result.amount).toBe(2_000_000n);
  });

  it("refuses, with nothing sent, when the claim pages cannot be read", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    await expect(
      runChainClaim(solanaCard([solanaItem("a")]), {
        host,
        chainId: 1,
        solanaRpc: { call: () => Promise.resolve({ value: [] }) },
      }),
    ).rejects.toMatchObject({
      kind: "unavailable",
      step: "preflight",
      retryable: true,
    });
    expect(host.sentSolanaTransactions).toHaveLength(0);
  });

  it("surfaces a reverted send instead of reporting a claim", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    host.nextTxError = new HostTxError("reverted", "custom program error: 0x1");
    await expect(
      runChainClaim(solanaCard([solanaItem("a"), solanaItem("b")]), {
        host,
        chainId: 1,
        chains: CHAINS,
        solanaRpc: solanaRpc(),
      }),
    ).rejects.toMatchObject({ kind: "reverted", retryable: true });
  });

  it("refuses an API claim that moves the wallet's tokens, with nothing sent", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    const send = vi.spyOn(host, "sendTransaction");
    const transfer = await testTransferInstruction({
      wallet: SOL_WALLET,
      to: SOL_OTHER,
      mint: SOL_MINT,
      amount: 1_000_000n,
    });
    const leaf = solanaItem("a");
    for (const instruction of [
      transfer,
      { ...(leaf.instruction ?? transfer), program: SOL_OTHER },
    ]) {
      await expect(
        runChainClaim(solanaCard([{ ...leaf, instruction }]), {
          host,
          chainId: 1,
          chains: CHAINS,
          solanaRpc: solanaRpc(),
        }),
      ).rejects.toMatchObject({ step: "preflight", retryable: false });
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses without a Solana RPC", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    await expect(
      runChainClaim(solanaCard([solanaItem("a")]), { host, chainId: 1 }),
    ).rejects.toMatchObject({ kind: "unavailable" });
  });
});

describe("runSolanaReferralClaim", () => {
  const balance = {
    chain: SOLANA_KEY,
    chain_name: "Local Solana",
    deployment_id: "lfd1_solana",
    encoding: "solana" as const,
    wallet: SOL_WALLET,
    claimable: "750000",
    instruction: { program: "Program", accounts: [], data: "cmVm" },
  };

  it("lets the active wallet submit for a linked referrer wallet", async () => {
    const active = "9xQeWvG816bUx9EPfEzxYVkFQWdG6EKqK4D6cKq7J4z";
    const host = new StubHostAdapter({ solanaWalletAddress: active });
    const result = await runSolanaReferralClaim(balance, {
      host,
      chains: CHAINS,
    });
    expect(result.amount).toBe(750_000n);
    expect(host.sentSolanaTransactions[0]).toMatchObject({
      from: active,
      deploymentId: "lfd1_solana",
      lookupTables: ["Table"],
    });
    expect(balance.instruction.accounts).toEqual([]);
  });

  it("refuses without an active Solana wallet", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: null });
    await expect(
      runSolanaReferralClaim(balance, { host }),
    ).rejects.toMatchObject({ kind: "unavailable", step: "preflight" });
  });

  it("refuses a balance with nothing to claim", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    const { instruction: _none, ...empty } = balance;
    await expect(runSolanaReferralClaim(empty, { host })).rejects.toMatchObject(
      {
        kind: "nothing_to_claim",
      },
    );
  });

  it("classifies a failed send", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    host.nextTxError = new HostTxError("rejected", "User rejected");
    await expect(
      runSolanaReferralClaim(balance, { host }),
    ).rejects.toMatchObject({
      kind: "rejected",
    });
  });
});
