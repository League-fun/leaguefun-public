import type { ChainInfo } from "@leaguefun/core";
import { cx } from "@leaguefun/ui";
import { ChainLogo } from "./ChainLogo";

/** A chain's name, always with its logo before it (DECISIONS 2026-10-14,
 * both wallets #2). */
export function ChainName({ chain }: { chain: ChainInfo }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <ChainLogo
        network={chain.encoding === "solana" ? "solana" : "base"}
        decorative
      />
      {chain.name}
    </span>
  );
}

/** The pill a chain picker and the chain filter share. */
export function chainPillClass(selected: boolean): string {
  return cx(
    "inline-flex min-h-11 shrink-0 items-center whitespace-nowrap rounded-full px-3 text-xs font-bold transition-colors sm:px-4 sm:text-sm",
    selected
      ? "bg-accent text-text-inverse"
      : "border border-line bg-surface text-text hover:border-line-strong",
  );
}
