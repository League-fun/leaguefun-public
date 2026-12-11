import {
  formatNativeAmount,
  formatUsdcAmount,
  parseAtomic,
} from "@leaguefun/core";
import type { AdminChainReport } from "./api";

export function nativeBalance(
  chain: AdminChainReport,
  value = chain.signer.balance_atomic,
): string {
  if (!value) return "—";
  return formatNativeAmount(parseAtomic(value) ?? 0n, chain.signer.asset);
}

export function usdcOrUnknown(value: string | null | undefined): string {
  return value == null ? "Unknown" : formatUsdcAmount(parseAtomic(value) ?? 0n);
}

export function forecastReadError(chain: AdminChainReport): string {
  return chain.read_errors.length > 0
    ? chain.read_errors.join("; ")
    : "The forecast could not be read.";
}

export function statusTone(chain: AdminChainReport) {
  return chain.status === "read_error"
    ? ("danger" as const)
    : chain.paused
      ? ("warn" as const)
      : ("success" as const);
}

export function signerTone(chain: AdminChainReport) {
  switch (chain.signer.level) {
    case "critical":
      return "danger" as const;
    case "warn":
      return "warn" as const;
    case "ok":
      return "success" as const;
    default:
      return "warn" as const;
  }
}
