import { performance } from "node:perf_hooks";
import { type Commitment, Connection } from "@solana/web3.js";
import { parseLocalRpcUrl } from "./deployment-guards.ts";

const MAX_TIMEOUT_MS = 120_000;
export function createBoundedLocalConnection(
  rpcUrl: string,
  options: {
    commitment: Commitment;
    perCallTimeoutMs: number;
    overallTimeoutMs: number;
  },
): Connection {
  parseLocalRpcUrl(rpcUrl);
  requireTimeout("perCallTimeoutMs", options.perCallTimeoutMs);
  requireTimeout("overallTimeoutMs", options.overallTimeoutMs);
  const deadline = performance.now() + options.overallTimeoutMs;
  return new Connection(rpcUrl, {
    commitment: options.commitment,
    disableRetryOnRateLimit: true,
    fetchMiddleware: (info, init, next) => {
      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) {
        throw new Error("local RPC overall deadline expired");
      }
      const requestInit = init ?? {};
      const signals = [
        AbortSignal.timeout(options.perCallTimeoutMs),
        AbortSignal.timeout(Math.max(1, Math.ceil(remainingMs))),
      ];
      if (requestInit.signal !== undefined && requestInit.signal !== null) {
        signals.push(requestInit.signal);
      }
      next(info, {
        ...requestInit,
        signal: AbortSignal.any(signals),
      });
    },
  });
}

function requireTimeout(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
    throw new RangeError(
      `${name} must be a positive integer no greater than ${MAX_TIMEOUT_MS}`,
    );
  }
}

// The local deploy confirms each step at "confirmed" and waits here once. With
// one validator, a confirmed slot cannot roll back, but the API's Solana reader
// reads at "finalized". Finalized trails the newest slot by about 31 slots, so
// a finalized wait per step cost the boot about 2 minutes (docs/DECISIONS.md,
// 2026-11-09).
export async function waitUntilFinalized(
  connection: Pick<Connection, "getSlot">,
  options: { timeoutMs: number; pollMs?: number } = { timeoutMs: 60_000 },
): Promise<void> {
  const target = await connection.getSlot("confirmed");
  const deadline = performance.now() + options.timeoutMs;
  while ((await connection.getSlot("finalized")) < target) {
    if (performance.now() > deadline) {
      throw new Error(
        `slot ${target} did not finalize in ${options.timeoutMs}ms`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 400));
  }
}
