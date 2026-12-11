import { encodeFunctionData } from "viem";
import { describe, expect, it, vi } from "vitest";
import type { GatewayConfigResponse, VoucherField } from "../api/types.ts";
import { gatewayAbi } from "./abis.ts";
import {
  COMPILED_VOUCHER_FIELDS,
  checkVoucherLayout,
  describeVoucherLayoutMismatch,
  gatewayPreflight,
  preflightGatewayConfig,
} from "./gatewayConfig.ts";

/** The descriptor a backend built from this repo's contract would serve. */
const GW_OK = "0x5FbDB2315678afecb367f032d93F642f64180aa3";

const MATCHING: VoucherField[] = COMPILED_VOUCHER_FIELDS.map((f) => ({ ...f }));

/**
 * The 9-field voucher a pre-`initialPrizepool` Gateway takes. A real shape: a
 * deployment can run it on one chain while a 10-field Gateway runs on another,
 * which is the mismatch this module exists for.
 */
const LEGACY_NINE_FIELD: VoucherField[] = MATCHING.filter(
  (f) => f.name !== "initialPrizepool",
);

/** The config a backend built from this repo's contract would serve. */
function baseConfig(): GatewayConfigResponse {
  return config();
}

function config(
  over: Partial<GatewayConfigResponse> = {},
): GatewayConfigResponse {
  return {
    gateway_address: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
    chain_id: 8453,
    voucher_version: "v3",
    voucher_fields: MATCHING,
    ...over,
  };
}

describe("checkVoucherLayout", () => {
  it("accepts the layout this build encodes", () => {
    expect(checkVoucherLayout(MATCHING)).toBeNull();
  });

  it("rejects the legacy 9-field voucher", () => {
    const m = checkVoucherLayout(LEGACY_NINE_FIELD);
    expect(m).toEqual({ kind: "length", expected: 10, actual: 9 });
    if (m === null) throw new Error("expected a mismatch");
    expect(describeVoucherLayoutMismatch(m)).toBe(
      "backend signs a 9-field voucher, this build encodes 10",
    );
  });

  it("rejects a reordering that keeps every name", () => {
    const base = MATCHING.map((f) => ({ ...f }));
    // nonce and deadline swapped, by slicing so no indexed access is needed.
    const swapped = [
      ...base.slice(0, 3),
      ...base.slice(3, 5).reverse(),
      ...base.slice(5),
    ];
    const m = checkVoucherLayout(swapped);
    expect(m?.kind).toBe("field");
    // Set membership is identical and only order differs, so a name-set
    // comparison passes this and encodes a tuple the contract cannot verify.
    expect(new Set(swapped.map((f) => f.name))).toEqual(
      new Set(MATCHING.map((f) => f.name)),
    );
  });

  it("rejects a retype that keeps every name and position", () => {
    const retyped = MATCHING.map((f) =>
      f.name === "leagueId" ? { ...f, type: "uint128" } : { ...f },
    );
    expect(checkVoucherLayout(retyped)).toEqual({
      kind: "field",
      index: 1,
      expected: { name: "leagueId", type: "uint256" },
      actual: { name: "leagueId", type: "uint128" },
    });
  });

  it("rejects `signature` not being last", () => {
    const moved = MATCHING.filter((f) => f.name !== "signature");
    moved.splice(0, 0, { name: "signature", type: "bytes" });
    expect(checkVoucherLayout(moved)?.kind).toBe("field");
  });

  it.each([
    ["null entry", null],
    ["missing type", { name: "caller" }],
    ["empty name", { name: "", type: "address" }],
    ["non-string type", { name: "caller", type: 7 }],
  ])("rejects a malformed entry: %s", (_label, bad) => {
    const fields = MATCHING.map((f) => ({ ...f }));
    fields[0] = bad as unknown as VoucherField;
    expect(checkVoucherLayout(fields)).toEqual({ kind: "malformed", index: 0 });
  });
});

describe("COMPILED_VOUCHER_FIELDS", () => {
  // The check is worthless when validated against a hand-typed copy rather
  // than the ABI the encoders use.
  it("is the gatewayAbi applyLeague voucher tuple, in order", () => {
    const applyLeague = gatewayAbi.find(
      (e) => e.type === "function" && e.name === "applyLeague",
    );
    const tuple = (applyLeague as { inputs: readonly unknown[] }).inputs[1] as {
      components: readonly VoucherField[];
    };
    expect(
      tuple.components.map((c) => ({ name: c.name, type: c.type })),
    ).toEqual(COMPILED_VOUCHER_FIELDS);
  });

  it("ends with `signature`, the last member of the Solidity struct", () => {
    expect(COMPILED_VOUCHER_FIELDS.at(-1)).toEqual({
      name: "signature",
      type: "bytes",
    });
  });

  // Ties the descriptor to real calldata: a wrong compiled layout does not
  // produce this selector.
  it("encodes applyLeague with selector 0x628d0f24", () => {
    const data = encodeFunctionData({
      abi: gatewayAbi,
      functionName: "applyLeague",
      args: [
        1n,
        {
          caller: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
          leagueId: 1n,
          functionSelector: "0x628d0f24",
          nonce: 0n,
          deadline: 0n,
          expectedValue: 0n,
          initialPrizepool: 0n,
          referrer: "0x0000000000000000000000000000000000000000",
          referralBps: 0n,
          signature: "0x",
        },
      ],
    });
    expect(data.slice(0, 10)).toBe("0x628d0f24");
  });
});

describe("preflightGatewayConfig", () => {
  it("passes a backend on the same chain with the same layout", () => {
    expect(
      preflightGatewayConfig(
        config(),
        8453,
        "0x5FbDB2315678afecb367f032d93F642f64180aa3",
      ),
    ).toEqual({ ok: true });
  });

  it("refuses a chain mismatch before any layout work", () => {
    const r = preflightGatewayConfig(
      config({ chain_id: 84532 }),
      8453,
      "0x5FbDB2315678afecb367f032d93F642f64180aa3",
    );
    expect(r).toEqual({
      ok: false,
      unanswerable: false,
      reason: "backend targets chain 84532, this session is on 8453",
    });
  });

  it("refuses a backend serving the legacy 9-field descriptor", () => {
    const r = preflightGatewayConfig(
      config({ voucher_fields: LEGACY_NINE_FIELD }),
      8453,
      "0x5FbDB2315678afecb367f032d93F642f64180aa3",
    );
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason).toBe(
      "backend signs a 9-field voucher, this build encodes 10",
    );
  });

  it.each(["", "0xnothex", "0x5FbDB2315678afecb367f032d93F642f64180aa"])(
    "refuses an invalid gateway_address: %s",
    (addr) => {
      const r = preflightGatewayConfig(
        config({ gateway_address: addr }),
        8453,
        "0x5FbDB2315678afecb367f032d93F642f64180aa3",
      );
      expect(r.ok).toBe(false);
      expect(r.ok === false && r.reason).toContain("invalid gateway_address");
    },
  );

  // There is deliberately no tolerant arm: every failure is fatal.
  it("never returns ok for any rejected config", () => {
    const bad = [
      config({ chain_id: 1 }),
      config({ voucher_fields: LEGACY_NINE_FIELD }),
      config({ gateway_address: "nope" }),
      config({ voucher_fields: [] }),
    ];
    for (const c of bad)
      expect(
        preflightGatewayConfig(
          c,
          8453,
          "0x5FbDB2315678afecb367f032d93F642f64180aa3",
        ).ok,
      ).toBe(false);
  });

  it("refuses a backend signing for a DIFFERENT Gateway with an identical tuple", () => {
    // Layout and chain both match and only verifyingContract differs, the case
    // two-of-three checking misses.
    const other = "0x1111111111111111111111111111111111111111";
    const r = preflightGatewayConfig(
      config({ gateway_address: other }),
      8453,
      "0x5FbDB2315678afecb367f032d93F642f64180aa3",
    );
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason).toBe(
      `backend signs for Gateway ${other}, this build transacts with 0x5FbDB2315678afecb367f032d93F642f64180aa3`,
    );
  });

  it("accepts the same address in different case", () => {
    // EIP-55 checksumming is a display convention, so a lowercase configured
    // address is the same contract.
    const r = preflightGatewayConfig(
      config({
        gateway_address:
          "0x5FbDB2315678afecb367f032d93F642f64180aa3".toLowerCase(),
      }),
      8453,
      "0x5FbDB2315678afecb367f032d93F642f64180aa3",
    );
    expect(r.ok).toBe(true);
  });
});

describe("preflightGatewayConfig — a 200 with no usable body", () => {
  // An endpoint that cannot answer must leave the money path unchanged.
  // `ApiResult.ok` does not imply a body: client.ts maps an unparseable body
  // on a 2xx to `{ ok: true, data: null }`, and `json<T>` is a cast, so `null`
  // arrives with no type error. Without the container guard that is a
  // TypeError, and it fails the join.
  it.each([
    ["null body (unparseable 200)", null],
    ["undefined body", undefined],
    ["a non-object body", "<html>502 Bad Gateway</html>"],
    [
      "an object with no voucher_fields",
      { gateway_address: GW_OK, chain_id: 8453 },
    ],
    [
      "voucher_fields that is not an array",
      { ...baseConfig(), voucher_fields: {} },
    ],
  ])("is UNANSWERABLE, not a mismatch: %s", (_label, body) => {
    const r = preflightGatewayConfig(
      body as never,
      8453,
      GW_OK as `0x${string}`,
    );

    expect(r.ok).toBe(false);
    // The distinction that matters: unanswerable skips, a mismatch refuses.
    expect(r.ok === false && r.unanswerable).toBe(true);
  });

  it("still reports a real disagreement as a mismatch, not as unanswerable", () => {
    const r = preflightGatewayConfig(
      { ...baseConfig(), chain_id: 1 } as never,
      8453,
      GW_OK as `0x${string}`,
    );

    expect(r.ok === false && r.unanswerable).toBe(false);
  });
});

describe("gatewayPreflight — memoisation", () => {
  const okClient = () => ({
    getGatewayConfig: vi
      .fn()
      .mockResolvedValue({ ok: true, data: baseConfig() }),
  });
  const expected = { chainId: 8453, gateway: GW_OK as `0x${string}` };

  it("reads the config once per client, not once per attempt", async () => {
    const client = okClient();

    const results = await Promise.all([
      gatewayPreflight(client, expected),
      gatewayPreflight(client, expected),
      gatewayPreflight(client, expected),
    ]);

    expect(results.every((r) => r.ok)).toBe(true);
    // The check sits immediately before the wallet prompt on every join,
    // create and retry, and the payload is a build constant.
    expect(client.getGatewayConfig).toHaveBeenCalledTimes(1);
  });

  it("does not share a verdict between clients", async () => {
    const a = okClient();
    const b = okClient();

    await gatewayPreflight(a, expected);
    await gatewayPreflight(b, expected);

    expect(a.getGatewayConfig).toHaveBeenCalledTimes(1);
    expect(b.getGatewayConfig).toHaveBeenCalledTimes(1);
  });

  it("does not cache a failure — a transient blip must not pin the session", async () => {
    const client = {
      getGatewayConfig: vi
        .fn()
        .mockRejectedValueOnce(new Error("ECONNREFUSED"))
        .mockResolvedValue({ ok: true, data: baseConfig() }),
    };

    const first = await gatewayPreflight(client, expected);
    expect(first.ok === false && first.unanswerable).toBe(true);

    const second = await gatewayPreflight(client, expected);
    expect(second.ok).toBe(true);
    expect(client.getGatewayConfig).toHaveBeenCalledTimes(2);
  });

  it("treats a non-ok result as unanswerable (503 gateway_not_configured)", async () => {
    const client = {
      getGatewayConfig: vi.fn().mockResolvedValue({ ok: false }),
    };

    const r = await gatewayPreflight(client, expected);

    expect(r.ok === false && r.unanswerable).toBe(true);
  });
});
