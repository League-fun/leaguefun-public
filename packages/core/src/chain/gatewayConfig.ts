import type { GatewayConfigResponse, VoucherField } from "../api/types.ts";
import { VOUCHER_COMPONENTS } from "./abis.ts";

/**
 * Check the backend's declared voucher layout against the one this build
 * encodes.
 *
 * `GET /gateway/config` reports the ABI tuple the backend's signer signs over.
 * This repo never encodes from that descriptor: `abis.ts` compiles in a single
 * layout (invariant 6). The endpoint is read for the failure it makes visible.
 *
 * The field list determines both the EIP-712 typehash and the function
 * selector, so a backend signing a different list does not mis-decode — the
 * contract reverts, after the user paid gas and, on a join, approved USDC. A
 * voucher for the wrong layout is a well-formed voucher, so nothing else on
 * the client can detect it.
 *
 * A deployment can run two revisions at once — a 9-field voucher on one
 * Gateway, a 10-field one with `initialPrizepool` on another — and a backend
 * serving the wrong descriptor for its chain is what this catches.
 */

/** Why a backend descriptor was rejected. */
export type VoucherLayoutMismatch =
  | { kind: "length"; expected: number; actual: number }
  | {
      kind: "field";
      index: number;
      expected: VoucherField;
      actual: VoucherField;
    }
  | { kind: "malformed"; index: number };

/** The layout this build encodes, in the order the contract hashes it. */
export const COMPILED_VOUCHER_FIELDS: readonly VoucherField[] =
  VOUCHER_COMPONENTS.map((c) => ({ name: c.name, type: c.type }));

/**
 * Compare a backend descriptor against `COMPILED_VOUCHER_FIELDS`. Null when
 * they match exactly: same length, same order, same names and types. Order is
 * compared, not set membership, because a reordered tuple encodes different
 * calldata while carrying identical field names.
 */
export function checkVoucherLayout(
  fields: readonly VoucherField[],
): VoucherLayoutMismatch | null {
  if (fields.length !== COMPILED_VOUCHER_FIELDS.length) {
    return {
      kind: "length",
      expected: COMPILED_VOUCHER_FIELDS.length,
      actual: fields.length,
    };
  }
  // entries() over the compiled list keeps `expected` non-optional under
  // noUncheckedIndexedAccess. The lengths are already known equal.
  for (const [i, expected] of COMPILED_VOUCHER_FIELDS.entries()) {
    const actual = fields[i];
    if (
      actual === undefined ||
      actual === null ||
      typeof actual !== "object" ||
      typeof actual.name !== "string" ||
      typeof actual.type !== "string" ||
      actual.name === "" ||
      actual.type === ""
    ) {
      return { kind: "malformed", index: i };
    }
    if (actual.name !== expected.name || actual.type !== expected.type) {
      return { kind: "field", index: i, expected, actual };
    }
  }
  return null;
}

/** A human-readable one-liner for logs and error surfaces. */
export function describeVoucherLayoutMismatch(
  m: VoucherLayoutMismatch,
): string {
  switch (m.kind) {
    case "length":
      return `backend signs a ${m.actual}-field voucher, this build encodes ${m.expected}`;
    case "malformed":
      return `backend voucher_fields[${m.index}] is malformed`;
    case "field":
      return `backend voucher_fields[${m.index}] is ${m.actual.type} ${m.actual.name}, this build encodes ${m.expected.type} ${m.expected.name}`;
  }
}

/**
 * What a gateway-config preflight concluded.
 *
 * Three arms, because "the backend disagrees" and "the backend did not answer"
 * are different outcomes. A disagreement is a voucher the contract would
 * reject and is fatal; refusing on an unanswerable check would add a failure
 * mode to the money path rather than remove one.
 *
 * The success arm carries no payload: after a pass the gateway address and
 * chain id are the caller's own inputs, compared equal. `voucher_version` is
 * not returned either — same tuple means same typehash means compatible, so a
 * version would be a field that looks like a check and is not.
 */
export type GatewayPreflight =
  | { ok: true }
  | { ok: false; unanswerable: false; reason: string }
  | { ok: false; unanswerable: true; reason: string };

/**
 * Decide whether it is safe to submit vouchers this backend signs.
 *
 * All three inputs to the EIP-712 domain the contract recovers against must
 * agree with what the client does:
 *
 *   - `verifyingContract` → `expectedGatewayAddress`, the proxy this build
 *     sends to
 *   - `chainId` → `expectedChainId`, the chain the wallet is connected to
 *   - the Voucher typehash → our compiled-in field list
 *
 * Two of the three is not enough: a backend signing for a different Gateway
 * with an identical 10-field tuple passes the layout and chain checks and
 * still fails signature recovery on-chain, after the gas and the approval.
 *
 * A mismatch is fatal, with no "encode anyway" path.
 */
export function preflightGatewayConfig(
  config: GatewayConfigResponse | null | undefined,
  expectedChainId: number,
  expectedGatewayAddress: `0x${string}`,
): GatewayPreflight {
  // `ApiResult.ok` does not imply a body: `client.ts` maps an unparseable body
  // on a 2xx to `{ ok: true, data: null }`, and `json<T>` is a cast, so `data`
  // arrives null with no type error. A 200 with an empty or non-JSON body is
  // what a proxy, load balancer or CDN interstitial produces, so it is the
  // "cannot answer" case and must not read as a mismatch.
  if (config === null || typeof config !== "object") {
    return {
      ok: false,
      unanswerable: true,
      reason: "no gateway config in the response body",
    };
  }
  if (!Array.isArray(config.voucher_fields)) {
    return {
      ok: false,
      unanswerable: true,
      reason: "gateway config carries no voucher_fields array",
    };
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(config.gateway_address)) {
    return {
      ok: false,
      unanswerable: false,
      reason: `invalid gateway_address "${config.gateway_address}"`,
    };
  }
  // Case-insensitive: EIP-55 checksumming is a display convention. The backend
  // returns a checksummed address and a configured one is often lowercase.
  if (
    config.gateway_address.toLowerCase() !==
    expectedGatewayAddress.toLowerCase()
  ) {
    return {
      ok: false,
      unanswerable: false,
      reason: `backend signs for Gateway ${config.gateway_address}, this build transacts with ${expectedGatewayAddress}`,
    };
  }
  if (config.chain_id !== expectedChainId) {
    return {
      ok: false,
      unanswerable: false,
      reason: `backend targets chain ${config.chain_id}, this session is on ${expectedChainId}`,
    };
  }
  const mismatch = checkVoucherLayout(config.voucher_fields);
  if (mismatch !== null) {
    return {
      ok: false,
      unanswerable: false,
      reason: describeVoucherLayoutMismatch(mismatch),
    };
  }
  return { ok: true };
}

/**
 * The preflight the money-path machines run, with the round trip memoised.
 *
 * `GET /gateway/config` is a build constant for the life of a backend process,
 * but the check sits immediately before the wallet prompt on every join, every
 * create and every retry. Reading it once per client keeps the safety and
 * takes the latency off the money path.
 *
 * Cached per client rather than per module: a module-level cache would leak
 * one test case's backend into the next, and a WeakMap lets a discarded
 * client's entry go with it.
 *
 * Only a settled verdict is cached. A rejected fetch is not, so a transient
 * blip does not pin the session into "unanswerable" for its whole life.
 */
const preflightCache = new WeakMap<
  GatewayPreflightClient,
  Promise<GatewayPreflight>
>();

/** The one method this needs — narrower than ApiClient, and easier to fake. */
export interface GatewayPreflightClient {
  getGatewayConfig(): Promise<
    { ok: true; data: GatewayConfigResponse } | { ok: false }
  >;
}

export function gatewayPreflight(
  client: GatewayPreflightClient,
  expected: { chainId: number; gateway: `0x${string}` },
): Promise<GatewayPreflight> {
  const cached = preflightCache.get(client);
  if (cached !== undefined) return cached;

  const pending = (async (): Promise<GatewayPreflight> => {
    let result: Awaited<ReturnType<GatewayPreflightClient["getGatewayConfig"]>>;
    try {
      result = await client.getGatewayConfig();
    } catch (error) {
      // A throw is a backend without the route, or a network blip. Not cached.
      preflightCache.delete(client);
      return {
        ok: false,
        unanswerable: true,
        reason: `gateway config unreachable: ${String(error)}`,
      };
    }
    if (!result.ok) {
      preflightCache.delete(client);
      return {
        ok: false,
        unanswerable: true,
        reason: "gateway config request failed",
      };
    }
    return preflightGatewayConfig(
      result.data,
      expected.chainId,
      expected.gateway,
    );
  })();

  preflightCache.set(client, pending);
  return pending;
}
