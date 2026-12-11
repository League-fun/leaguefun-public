import { describe, expect, it, vi } from "vitest";
import type { ChainReader } from "./reads.ts";
import {
  readClaimable,
  readGatewayPaused,
  readGatewayStatus,
  readIsPlayerInLeague,
  readLeague,
  readPaymentToken,
  readProPrice,
  readReferralClaimable,
  readUsdcAllowance,
  readUsdcBalance,
} from "./reads.ts";

const GATEWAY = "0xA51c1fc2f0D1a1b8494Ed1FE312d7C3a78Ed91C0" as const;
const USDC = "0x5FbDB2315678afecb367f032d93F642f64180aa3" as const;
const WALLET = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;

function reader(result: unknown, extras: Partial<ChainReader> = {}) {
  const readContract = vi.fn().mockResolvedValue(result);
  const client: ChainReader = {
    readContract,
    getChainId: vi.fn().mockResolvedValue(31337),
    getCode: vi.fn().mockResolvedValue("0x60806040"),
    getBalance: vi.fn().mockResolvedValue(0n),
    getGasPrice: vi.fn().mockResolvedValue(0n),
    getTransactionReceipt: vi
      .fn()
      .mockRejectedValue(new Error("unexpected receipt read")),
    getBlock: vi.fn().mockResolvedValue({ number: 0n, timestamp: 0n }),
    ...extras,
  };
  return { client, readContract };
}

describe("ERC-20 reads", () => {
  it("reads a balance in atomic units", async () => {
    const { client, readContract } = reader(5_000_000n);

    await expect(
      readUsdcBalance(client, { usdcAddress: USDC, owner: WALLET }),
    ).resolves.toBe(5_000_000n);
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: USDC,
        functionName: "balanceOf",
        args: [WALLET],
      }),
    );
  });

  it("reads an allowance scoped to owner and spender", async () => {
    const { client, readContract } = reader(0n);

    await expect(
      readUsdcAllowance(client, {
        usdcAddress: USDC,
        owner: WALLET,
        spender: GATEWAY,
      }),
    ).resolves.toBe(0n);
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({
        functionName: "allowance",
        args: [WALLET, GATEWAY],
      }),
    );
  });
});

describe("Gateway reads", () => {
  it("maps the numeric league status enum to a name", async () => {
    const { client } = reader({
      id: 7n,
      prizepool: 20_000_000n,
      players: [WALLET],
      status: 1,
    });

    await expect(
      readLeague(client, { gatewayAddress: GATEWAY, contractLeagueId: 7n }),
    ).resolves.toEqual({
      id: 7n,
      prizepool: 20_000_000n,
      players: [WALLET],
      status: "completed",
    });
  });

  it("falls back to active for an unknown status rather than undefined", async () => {
    const { client } = reader({
      id: 1n,
      prizepool: 0n,
      players: [],
      status: 99,
    });

    const league = await readLeague(client, {
      gatewayAddress: GATEWAY,
      contractLeagueId: 1n,
    });
    expect(league.status).toBe("active");
  });

  it("reads claimable prize and referral balances", async () => {
    const prizes = reader(3_000_000n);
    const referrals = reader(150_000n);

    await expect(
      readClaimable(prizes.client, {
        gatewayAddress: GATEWAY,
        player: WALLET,
      }),
    ).resolves.toBe(3_000_000n);
    await expect(
      readReferralClaimable(referrals.client, {
        gatewayAddress: GATEWAY,
        referrer: WALLET,
      }),
    ).resolves.toBe(150_000n);
  });

  it("reads participation, PRO price and payment token", async () => {
    await expect(
      readIsPlayerInLeague(reader(true).client, {
        gatewayAddress: GATEWAY,
        contractLeagueId: 7n,
        player: WALLET,
      }),
    ).resolves.toBe(true);
    await expect(
      readProPrice(reader(100_000_000n).client, { gatewayAddress: GATEWAY }),
    ).resolves.toBe(100_000_000n);
    await expect(
      readPaymentToken(reader(USDC).client, { gatewayAddress: GATEWAY }),
    ).resolves.toBe(USDC);
  });

  it("reads the pause switch — pause freezes claims, so flows must see it", async () => {
    const { client, readContract } = reader(true);

    await expect(
      readGatewayPaused(client, { gatewayAddress: GATEWAY }),
    ).resolves.toBe(true);
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({ address: GATEWAY, functionName: "paused" }),
    );
  });
});

describe("readGatewayStatus", () => {
  it("reports deployed when bytecode is present", async () => {
    const { client } = reader(null);

    await expect(
      readGatewayStatus(client, { gatewayAddress: GATEWAY }),
    ).resolves.toEqual({ chainId: 31337, deployed: true });
  });

  it("reports not-deployed when the address has no bytecode", async () => {
    const { client } = reader(null, {
      getCode: vi.fn().mockResolvedValue("0x"),
    });

    await expect(
      readGatewayStatus(client, { gatewayAddress: GATEWAY }),
    ).resolves.toEqual({ chainId: 31337, deployed: false });
  });

  it("reports null (not false) when no address is configured", async () => {
    // "Not configured" and "configured but wrong" are different problems, and
    // the status card says which.
    const { client } = reader(null);

    await expect(
      readGatewayStatus(client, { gatewayAddress: "" }),
    ).resolves.toEqual({ chainId: 31337, deployed: null });
    await expect(
      readGatewayStatus(client, { gatewayAddress: "not-an-address" }),
    ).resolves.toEqual({ chainId: 31337, deployed: null });
  });
});
