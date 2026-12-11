import {
  PayFromWalletError,
  type PersistedFunding,
  payFundingKey,
} from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { payFundingStore } from "../lib/joinStore";
import { usePayFromWallet } from "./usePayFromWallet";

const FROM = "0x00000000000000000000000000000000000000bb" as const;
const TO = "0x00000000000000000000000000000000000000aa" as const;
const USDC = "0x0000000000000000000000000000000000000002" as const;
const DID = "did:privy:me";

const mock = vi.hoisted(() => ({
  pay: vi.fn(),
  did: "did:privy:me" as string | null,
  usdc: "0x0000000000000000000000000000000000000002" as string | null,
  host: { kind: "web" },
}));

vi.mock("@leaguefun/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@leaguefun/core")>()),
  payFromWalletOnce: mock.pay,
}));
vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({ host: mock.host, did: mock.did }),
}));
vi.mock("../lib/chain", () => ({
  get usdcAddress() {
    return mock.usdc;
  },
  publicClient: { chain: { id: 31337 } },
}));

function setup() {
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook(() => usePayFromWallet(FROM, TO), { wrapper });
  return { ...hook, invalidate };
}

beforeEach(() => {
  window.localStorage.clear();
  mock.pay.mockReset();
  mock.did = DID;
  mock.usdc = USDC;
});
afterEach(() => window.localStorage.clear());

describe("usePayFromWallet", () => {
  it("hands core the session host, the saved-payment store and its key", async () => {
    mock.pay.mockResolvedValue({ hash: "0x1", from: FROM, to: TO, amount: 7n });
    const { result, invalidate } = setup();
    await act(() => result.current.run(7n));

    expect(mock.pay).toHaveBeenCalledWith(
      expect.objectContaining({
        host: mock.host,
        store: expect.objectContaining({ readFunding: expect.any(Function) }),
        key: payFundingKey(DID, FROM, TO),
        from: FROM,
        to: TO,
        amount: 7n,
        usdcAddress: USDC,
      }),
    );
    expect(result.current.result?.amount).toBe(7n);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["chain"] });
  });

  it("refuses without on-chain addresses or a session", async () => {
    mock.usdc = null;
    const { result } = setup();
    await act(() => result.current.run(7n));
    expect(result.current.error?.kind).toBe("unavailable");
    expect(mock.pay).not.toHaveBeenCalled();
  });

  it("keeps the error and shows a signed payment that still waits", async () => {
    const key = payFundingKey(DID, FROM, TO);
    mock.pay.mockImplementation(() => {
      const record: PersistedFunding = {
        leagueId: key,
        from: FROM,
        to: TO,
        value: "7",
        validAfter: "0",
        validBefore: String(Math.floor(Date.now() / 1000) + 300),
        nonce: `0x${"ab".repeat(32)}`,
        signature: `0x${"cd".repeat(65)}`,
        landed: false,
        hash: null,
        savedAt: Date.now(),
      };
      payFundingStore(DID).writeFunding(record);
      return Promise.reject(
        new PayFromWalletError("timeout", "submit", "wait", {
          retryable: false,
        }),
      );
    });
    const { result } = setup();
    expect(result.current.saved).toBeNull();
    await act(() => result.current.run(7n));
    expect(result.current.error?.kind).toBe("timeout");
    expect(result.current.saved?.value).toBe("7");
  });
});
