import {
  decodeFunctionData,
  encodeAbiParameters,
  type hashTypedData,
  keccak256,
  parseAbi,
  recoverTypedDataAddress,
  toHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChainReader } from "./chain/reads.ts";
import { payFromWalletFailure } from "./deposit.ts";
import { HostTxError, StubHostAdapter } from "./host/HostAdapter.ts";
import {
  buildReceiveWithAuthorization,
  encodeReceiveWithAuthorization,
  PayFromWalletError,
  payFromWallet,
} from "./payFromWallet.ts";

// anvil account 1: a stand-in for MetaMask.
const BROUGHT_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;
const brought = privateKeyToAccount(BROUGHT_KEY);
const LEAGUE_WALLET = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;
const BASE_CHAIN_ID = 8453;
const NOW = Date.parse("2026-10-12T12:00:00Z");
/** Chain time, in seconds, as the latest block reports it. */
const CHAIN_NOW = BigInt(NOW / 1000);
const TEN_MINUTES_MS = 10 * 60 * 1000;

const fixedBytes = (fill: number) => (length: number) =>
  new Uint8Array(length).fill(fill);

/** Base USDC's `DOMAIN_SEPARATOR()`, read on 2026-10-12. */
const BASE_DOMAIN_SEPARATOR =
  "0x02fa7265e7c5d81118673727957699e4d68f74cd74b7db77da710fe8a2c7834f";

function reader(
  balances: Record<string, bigint>,
  separator: string = BASE_DOMAIN_SEPARATOR,
  chainNow: () => Promise<bigint> = () => Promise.resolve(CHAIN_NOW),
  tokenName = "USD Coin",
): ChainReader {
  return {
    readContract: ({ functionName, args }) => {
      if (functionName === "DOMAIN_SEPARATOR") {
        return Promise.resolve(separator);
      }
      if (functionName === "name") return Promise.resolve(tokenName);
      if (functionName !== "balanceOf") {
        return Promise.reject(new Error(`unexpected read ${functionName}`));
      }
      const owner = String(args?.[0]).toLowerCase();
      return Promise.resolve(balances[owner] ?? 0n);
    },
    getChainId: () => Promise.resolve(BASE_CHAIN_ID),
    getCode: () => Promise.resolve("0x"),
    getBalance: () => Promise.resolve(0n),
    getGasPrice: () => Promise.resolve(1n),
    getTransactionReceipt: () =>
      Promise.reject(new Error("unexpected receipt read")),
    getBlock: async () => ({ number: 1n, timestamp: await chainNow() }),
  };
}

function hostWithSigner() {
  const host = new StubHostAdapter({
    walletAddress: LEAGUE_WALLET,
    chainId: BASE_CHAIN_ID,
    gas: "sponsored",
  });
  host.typedDataSigner = (typedData) =>
    brought.signTypedData(
      typedData as Parameters<typeof brought.signTypedData>[0],
    );
  return host;
}

function params(host: StubHostAdapter, balance = 10_000_000n) {
  return {
    host,
    chain: reader({ [brought.address.toLowerCase()]: balance }),
    from: brought.address,
    to: LEAGUE_WALLET,
    amount: 5_000_000n,
    chainId: BASE_CHAIN_ID,
    usdcAddress: BASE_USDC,
    randomBytes: fixedBytes(0xab),
  };
}

describe("buildReceiveWithAuthorization", () => {
  it("matches FiatToken 2.2's typehash, field for field", () => {
    const { typedData } = buildReceiveWithAuthorization({
      from: brought.address,
      to: LEAGUE_WALLET,
      value: 1n,
      chainId: BASE_CHAIN_ID,
      usdcAddress: BASE_USDC,
      tokenName: "USD Coin",
      nowSeconds: CHAIN_NOW,
      randomBytes: fixedBytes(1),
    });
    const fields = typedData.types.ReceiveWithAuthorization ?? [];
    const encoded = `ReceiveWithAuthorization(${fields
      .map((field) => `${field.type} ${field.name}`)
      .join(",")})`;
    expect(encoded).toBe(
      "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)",
    );
    // RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), read from Base USDC on 2026-10-12.
    expect(keccak256(toHex(encoded))).toBe(
      "0xd099cc98ef71107a616c4f0f941f04c322d8e254fe26b3c6668db87aae413de8",
    );
    expect(Object.keys(typedData.types)).toEqual(["ReceiveWithAuthorization"]);
    expect(typedData.primaryType).toBe("ReceiveWithAuthorization");
  });

  it("uses Base USDC's domain on the given chain and token", () => {
    const { typedData } = buildReceiveWithAuthorization({
      from: brought.address,
      to: LEAGUE_WALLET,
      value: 1n,
      chainId: BASE_CHAIN_ID,
      usdcAddress: BASE_USDC,
      tokenName: "USD Coin",
      nowSeconds: CHAIN_NOW,
      randomBytes: fixedBytes(1),
    });
    expect(typedData.domain).toEqual({
      name: "USD Coin",
      version: "2",
      chainId: BASE_CHAIN_ID,
      verifyingContract: BASE_USDC,
    });
    // The domain separator Base USDC returns, recomputed from these values.
    const separator = keccak256(
      encodeAbiParameters(
        [
          { type: "bytes32" },
          { type: "bytes32" },
          { type: "bytes32" },
          { type: "uint256" },
          { type: "address" },
        ],
        [
          keccak256(
            toHex(
              "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)",
            ),
          ),
          keccak256(toHex("USD Coin")),
          keccak256(toHex("2")),
          BigInt(BASE_CHAIN_ID),
          BASE_USDC,
        ],
      ),
    );
    expect(separator).toBe(
      "0x02fa7265e7c5d81118673727957699e4d68f74cd74b7db77da710fe8a2c7834f",
    );
  });

  it("takes the nonce from the injected RNG and sets the time window in seconds", () => {
    const build = (fill: number) =>
      buildReceiveWithAuthorization({
        from: brought.address,
        to: LEAGUE_WALLET,
        value: 5n,
        chainId: BASE_CHAIN_ID,
        usdcAddress: BASE_USDC,
        tokenName: "USD Coin",
        nowSeconds: CHAIN_NOW,
        randomBytes: fixedBytes(fill),
      });
    const a = build(0x11).authorization;
    const b = build(0x22).authorization;
    expect(a.nonce).toBe(`0x${"11".repeat(32)}`);
    expect(b.nonce).not.toBe(a.nonce);
    expect(a.validAfter).toBe(0n);
    expect(a.validBefore).toBe(CHAIN_NOW + 300n);
  });

  it("draws a fresh 32-byte nonce from the platform RNG by default", () => {
    const build = () =>
      buildReceiveWithAuthorization({
        from: brought.address,
        to: LEAGUE_WALLET,
        value: 5n,
        chainId: BASE_CHAIN_ID,
        usdcAddress: BASE_USDC,
        tokenName: "USD Coin",
        nowSeconds: CHAIN_NOW,
      }).authorization.nonce;
    const first = build();
    expect(first).toMatch(/^0x[0-9a-f]{64}$/);
    expect(build()).not.toBe(first);
  });

  it("refuses an RNG that returns the wrong length", () => {
    expect(() =>
      buildReceiveWithAuthorization({
        from: brought.address,
        to: LEAGUE_WALLET,
        value: 5n,
        chainId: BASE_CHAIN_ID,
        usdcAddress: BASE_USDC,
        tokenName: "USD Coin",
        nowSeconds: CHAIN_NOW,
        randomBytes: () => new Uint8Array(16),
      }),
    ).toThrow(/32 bytes/);
  });
});

describe("encodeReceiveWithAuthorization", () => {
  it("encodes the bytes-signature overload against the token", () => {
    const { authorization } = buildReceiveWithAuthorization({
      from: brought.address,
      to: LEAGUE_WALLET,
      value: 7n,
      chainId: BASE_CHAIN_ID,
      usdcAddress: BASE_USDC,
      tokenName: "USD Coin",
      nowSeconds: CHAIN_NOW,
      randomBytes: fixedBytes(3),
    });
    const tx = encodeReceiveWithAuthorization({
      usdcAddress: BASE_USDC,
      authorization,
      signature: "0x1234",
    });
    expect(tx.to).toBe(BASE_USDC);
    const decoded = decodeFunctionData({
      abi: parseAbi([
        "function receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)",
      ]),
      data: tx.data ?? "0x",
    });
    expect(decoded.args).toEqual([
      brought.address,
      LEAGUE_WALLET,
      7n,
      0n,
      authorization.validBefore,
      authorization.nonce,
      "0x1234",
    ]);
  });
});

describe("payFromWallet", () => {
  it("has the brought wallet sign and the League.fun wallet submit", async () => {
    const host = hostWithSigner();

    const result = await payFromWallet(params(host));

    expect(host.signedTypedData).toHaveLength(1);
    const signed = host.signedTypedData[0];
    expect(signed?.address).toBe(brought.address);
    expect(signed?.typedData.message.to).toBe(LEAGUE_WALLET);
    expect(signed?.typedData.message.value).toBe(5_000_000n);

    expect(host.sentTransactions).toHaveLength(1);
    const send = host.sentTransactions[0];
    // FiatToken requires msg.sender == to.
    expect(send?.from).toBe(LEAGUE_WALLET);
    expect(send?.to).toBe(BASE_USDC);
    expect(send?.signing).toBe("auto");
    expect(send?.intent?.title).toContain("5.00");
    expect(send?.intent?.description).toContain(LEAGUE_WALLET);

    // The submitted signature recovers to the brought wallet.
    const decoded = decodeFunctionData({
      abi: parseAbi([
        "function receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)",
      ]),
      data: send?.data ?? "0x",
    });
    const typedData = signed?.typedData as Parameters<typeof hashTypedData>[0];
    expect(
      await recoverTypedDataAddress({
        ...typedData,
        signature: decoded.args[6],
      }),
    ).toBe(brought.address);

    expect(result).toEqual({
      hash: expect.stringMatching(/^0x/),
      from: brought.address,
      to: LEAGUE_WALLET,
      amount: 5_000_000n,
    });
  });

  it("signs Base Sepolia USDC's domain, whose name is USDC", async () => {
    const SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as const;
    const SEPOLIA_CHAIN_ID = 84532;
    // Base Sepolia USDC's `DOMAIN_SEPARATOR()`, read on 2026-10-13.
    const SEPOLIA_DOMAIN_SEPARATOR =
      "0x71f17a3b2ff373b803d70a5a07c046c1a2bc8e89c09ef722fcb047abe94c9818";
    const host = hostWithSigner();

    await payFromWallet({
      ...params(host),
      chainId: SEPOLIA_CHAIN_ID,
      usdcAddress: SEPOLIA_USDC,
      chain: reader(
        { [brought.address.toLowerCase()]: 10_000_000n },
        SEPOLIA_DOMAIN_SEPARATOR,
        undefined,
        "USDC",
      ),
    });

    expect(host.signedTypedData[0]?.typedData.domain).toEqual({
      name: "USDC",
      version: "2",
      chainId: SEPOLIA_CHAIN_ID,
      verifyingContract: SEPOLIA_USDC,
    });
    expect(host.sentTransactions).toHaveLength(1);
  });

  it("refuses before any prompt when the brought wallet holds too little", async () => {
    const host = hostWithSigner();

    const error = await payFromWallet(params(host, 4_999_999n)).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(PayFromWalletError);
    expect(error).toMatchObject({
      kind: "insufficient_funds",
      step: "balance",
    });
    expect(host.signedTypedData).toHaveLength(0);
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("refuses an ERC-6492 signature and sends nothing", async () => {
    const host = hostWithSigner();
    // The ERC-6492 magic suffix, 32 bytes of 0x6492.
    host.typedDataSigner = () =>
      Promise.resolve(`0x${"ab".repeat(65)}${"6492".repeat(16)}` as const);

    const error = await payFromWallet(params(host)).catch((e: unknown) => e);

    expect(error).toMatchObject({
      kind: "undeployed_smart_wallet",
      step: "sign",
      retryable: false,
    });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("passes a rejected prompt through as `rejected`", async () => {
    const host = hostWithSigner();
    host.typedDataSigner = () =>
      Promise.reject(Object.assign(new Error("User rejected"), { code: 4001 }));

    const error = await payFromWallet(params(host)).catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "rejected", step: "sign" });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("says when the host cannot sign typed data", async () => {
    const host = hostWithSigner();
    const bare = Object.assign(Object.create(host), {
      signTypedData: undefined,
    }) as StubHostAdapter;

    const error = await payFromWallet(params(bare)).catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "unavailable", step: "sign" });
  });

  it("marks a submit timeout after broadcast as not retryable", async () => {
    const host = hostWithSigner();
    host.nextTxError = new HostTxError("timeout", "receipt wait", {
      hash: `0x${"cd".repeat(32)}`,
    });

    const error = await payFromWallet(params(host)).catch((e: unknown) => e);

    expect(error).toMatchObject({
      kind: "timeout",
      step: "submit",
      retryable: false,
    });
  });

  it("refuses a zero amount", async () => {
    const host = hostWithSigner();
    const error = await payFromWallet({ ...params(host), amount: 0n }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(PayFromWalletError);
    expect(host.signedTypedData).toHaveLength(0);
  });

  it("refuses the League.fun wallet as the source, in any letter case", async () => {
    const host = hostWithSigner();
    const error = await payFromWallet({
      ...params(host),
      from: LEAGUE_WALLET.toLowerCase() as `0x${string}`,
    }).catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "invalid_wallets" });
    expect(host.signedTypedData).toHaveLength(0);
  });

  it("refuses a recipient that is not the session's League.fun wallet", async () => {
    const host = hostWithSigner();
    const error = await payFromWallet({
      ...params(host),
      to: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
    }).catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "invalid_wallets" });
    expect(host.signedTypedData).toHaveLength(0);
  });

  it("refuses before the prompt when the token's domain differs", async () => {
    const host = hostWithSigner();
    const error = await payFromWallet({
      ...params(host),
      chain: reader(
        { [brought.address.toLowerCase()]: 10_000_000n },
        `0x${"00".repeat(32)}`,
      ),
    }).catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "domain_mismatch", step: "sign" });
    expect(host.signedTypedData).toHaveLength(0);
  });

  it("refuses to submit when the prompt used up the validity window", async () => {
    const host = hostWithSigner();
    let chainNow = CHAIN_NOW;
    const sign = host.typedDataSigner;
    host.typedDataSigner = async (typedData, address) => {
      // The player left the wallet prompt open for over four minutes.
      chainNow += 250n;
      return sign(typedData, address);
    };
    const onSigned = vi.fn();

    const error = await payFromWallet({
      ...params(host),
      chain: reader(
        { [brought.address.toLowerCase()]: 10_000_000n },
        BASE_DOMAIN_SEPARATOR,
        () => Promise.resolve(chainNow),
      ),
      onSigned,
    }).catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "authorization_expired" });
    expect(onSigned).not.toHaveBeenCalled();
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("hands the signature to onSigned before the submit", async () => {
    const host = hostWithSigner();
    const order: string[] = [];
    const send = host.sendTransaction.bind(host);
    host.sendTransaction = (tx) => {
      order.push("submit");
      return send(tx);
    };

    await payFromWallet({
      ...params(host),
      onSigned: (signed) => {
        order.push("saved");
        expect(signed.authorization.nonce).toBe(`0x${"ab".repeat(32)}`);
      },
    });

    expect(order).toEqual(["saved", "submit"]);
  });
});

describe("payFromWallet — chain time, not the device clock", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["ahead", TEN_MINUTES_MS],
    ["behind", -TEN_MINUTES_MS],
  ])(
    "signs from chain time when the device clock is 10 minutes %s",
    async (_, skew) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NOW + skew);
      const host = hostWithSigner();

      await payFromWallet(params(host));

      expect(host.signedTypedData[0]?.typedData.message.validBefore).toBe(
        CHAIN_NOW + 300n,
      );
      expect(host.sentTransactions).toHaveLength(1);
    },
  );

  it("refuses to submit once chain time uses up the window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const host = hostWithSigner();
    // Signed at CHAIN_NOW; the block after the prompt is 250 s later.
    const reads = [CHAIN_NOW, CHAIN_NOW + 250n];
    const onSigned = vi.fn();

    const error = await payFromWallet({
      ...params(host),
      chain: reader(
        { [brought.address.toLowerCase()]: 10_000_000n },
        BASE_DOMAIN_SEPARATOR,
        () => Promise.resolve(reads.shift() ?? CHAIN_NOW + 250n),
      ),
      onSigned,
    }).catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "authorization_expired" });
    expect(onSigned).not.toHaveBeenCalled();
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("signs nothing and offers a safe retry when the block read times out", async () => {
    const host = hostWithSigner();

    const error = await payFromWallet({
      ...params(host),
      chain: reader(
        { [brought.address.toLowerCase()]: 10_000_000n },
        BASE_DOMAIN_SEPARATOR,
        () => Promise.reject(new Error("request timed out")),
      ),
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PayFromWalletError);
    expect(error).toMatchObject({
      kind: "unknown",
      step: "sign",
      retryable: true,
    });
    const copy = payFromWalletFailure(error as PayFromWalletError);
    expect(copy.body).toContain("Nothing was sent");
    expect(copy.body).not.toMatch(/on its way|may still arrive/);
    expect(host.signedTypedData).toHaveLength(0);
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("sends nothing when the block read after the prompt fails", async () => {
    const host = hostWithSigner();
    let reads = 0;
    const onSigned = vi.fn();

    const error = await payFromWallet({
      ...params(host),
      chain: reader(
        { [brought.address.toLowerCase()]: 10_000_000n },
        BASE_DOMAIN_SEPARATOR,
        () =>
          reads++ === 0
            ? Promise.resolve(CHAIN_NOW)
            : Promise.reject(new Error("rpc down")),
      ),
      onSigned,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PayFromWalletError);
    expect(error).toMatchObject({ step: "submit" });
    expect(onSigned).not.toHaveBeenCalled();
    expect(host.sentTransactions).toHaveLength(0);
  });
});

describe("payFromWallet — the Farcaster wallet falls back to a transfer", () => {
  const SIX_FOUR_NINE_TWO =
    `0x${"ab".repeat(65)}${"6492".repeat(16)}` as `0x${string}`;
  const transferAbi = parseAbi([
    "function transfer(address to, uint256 amount)",
  ]);

  function miniAppHost() {
    const host = hostWithSigner();
    Object.defineProperty(host, "kind", { value: "farcaster" });
    return host;
  }

  it("sends a plain transfer when the wallet is an undeployed smart wallet", async () => {
    const host = miniAppHost();
    host.typedDataSigner = () => Promise.resolve(SIX_FOUR_NINE_TWO);

    const result = await payFromWallet(params(host));

    expect(host.sentTransactions).toHaveLength(1);
    const sent = host.sentTransactions[0];
    // The Farcaster wallet sends it, with its own prompt and gas.
    expect(sent).toMatchObject({
      to: BASE_USDC,
      from: brought.address,
      allowLinkedExternalWallet: true,
    });
    expect(sent?.signing).toBeUndefined();
    const call = decodeFunctionData({
      abi: transferAbi,
      data: sent?.data as `0x${string}`,
    });
    expect(call.args).toEqual([LEAGUE_WALLET, 5_000_000n]);
    expect(result).toMatchObject({
      from: brought.address,
      to: LEAGUE_WALLET,
      amount: 5_000_000n,
    });
  });

  it("hands the transfer to onTransfer before the send", async () => {
    const host = miniAppHost();
    host.typedDataSigner = () => Promise.resolve(SIX_FOUR_NINE_TWO);
    const order: string[] = [];
    const send = host.sendTransaction.bind(host);
    host.sendTransaction = (tx) => {
      order.push("send");
      return send(tx);
    };

    await payFromWallet({
      ...params(host),
      onTransfer: (transfer) => {
        order.push("saved");
        expect(transfer).toEqual({
          from: brought.address,
          to: LEAGUE_WALLET,
          value: 5_000_000n,
          pendingUntil: CHAIN_NOW + 600n,
        });
      },
    });

    expect(order).toEqual(["saved", "send"]);
  });

  it.each([
    ["restarts the window from the block after the prompt", false, 400n],
    ["keeps the earlier window when that block read fails", true, 0n],
  ])("hands the hash to onTransferSent and %s", async (_, fail, after) => {
    const host = miniAppHost();
    host.typedDataSigner = () => Promise.resolve(SIX_FOUR_NINE_TWO);
    // The sign step, the transfer, then the broadcast read the block.
    const reads = [CHAIN_NOW, CHAIN_NOW];
    const onTransferSent = vi.fn();

    await payFromWallet({
      ...params(host),
      chain: reader(
        { [brought.address.toLowerCase()]: 10_000_000n },
        BASE_DOMAIN_SEPARATOR,
        () => {
          const next = reads.shift();
          if (next !== undefined) return Promise.resolve(next);
          return fail
            ? Promise.reject(new Error("rpc down"))
            : Promise.resolve(CHAIN_NOW + after);
        },
      ),
      onTransferSent,
    });

    expect(host.sentTransactions).toHaveLength(1);
    expect(onTransferSent).toHaveBeenCalledWith({
      hash: `0x${"01".repeat(32)}`,
      pendingUntil: CHAIN_NOW + after + 600n,
    });
  });

  it("sends a plain transfer when the wallet lacks typed-data signing", async () => {
    const host = miniAppHost();
    host.typedDataSigner = () =>
      Promise.reject({ code: 4200, message: "Unsupported method" });

    await payFromWallet(params(host));

    expect(host.sentTransactions).toHaveLength(1);
    expect(host.sentTransactions[0]?.from).toBe(brought.address);
  });

  it("does not fall back after a cancelled prompt", async () => {
    const host = miniAppHost();
    host.typedDataSigner = () =>
      Promise.reject(Object.assign(new Error("User rejected"), { code: 4001 }));

    const error = await payFromWallet(params(host)).catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "rejected", step: "sign" });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("does not fall back after a cancelled prompt with no error code", async () => {
    const host = miniAppHost();
    host.typedDataSigner = () =>
      Promise.reject(new Error("User rejected the request."));

    const error = await payFromWallet(params(host)).catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "rejected", step: "sign" });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("does not fall back when the wallet holds too little", async () => {
    const host = miniAppHost();
    host.typedDataSigner = () => Promise.resolve(SIX_FOUR_NINE_TWO);

    const error = await payFromWallet(params(host, 1n)).catch(
      (e: unknown) => e,
    );

    expect(error).toMatchObject({ kind: "insufficient_funds" });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("does not fall back on the web, where the player picks another method", async () => {
    const host = hostWithSigner();
    host.typedDataSigner = () => Promise.resolve(SIX_FOUR_NINE_TWO);

    const error = await payFromWallet(params(host)).catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "undeployed_smart_wallet" });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("marks a transfer timeout after broadcast as not retryable", async () => {
    const host = miniAppHost();
    host.typedDataSigner = () => Promise.resolve(SIX_FOUR_NINE_TWO);
    host.nextTxError = new HostTxError("timeout", "receipt wait", {
      hash: "0xfeed",
    });

    const error = await payFromWallet(params(host)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PayFromWalletError);
    expect(error).toMatchObject({
      kind: "timeout",
      step: "submit",
      retryable: false,
      hash: "0xfeed",
    });
  });
});
