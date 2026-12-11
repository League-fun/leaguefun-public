import { shortAddress } from "@leaguefun/core";
import { cx } from "@leaguefun/ui";
import { ChainLogo } from "./ChainLogo";

/**
 * The chain a join runs on, and the wallet that pays on it. The draft's join
 * bar and the join sheet both show it, so the chain is named before and while
 * the player pays.
 */
export function JoinChain({
  name,
  encoding,
  address,
  free,
  className,
}: {
  name: string;
  encoding: "evm" | "solana";
  /** The player's wallet on this chain; null while none exists. */
  address: string | null;
  free: boolean;
  className?: string;
}) {
  return (
    <p
      data-slot="join-chain"
      className={cx(
        "flex flex-wrap items-center gap-x-1.5 gap-y-1 text-text-secondary",
        className,
      )}
    >
      <ChainLogo
        network={encoding === "solana" ? "solana" : "base"}
        decorative
      />
      <span className="font-semibold text-text">{name}</span>
      {address ? (
        <span>
          · {free ? "Entered" : "Paid"} from your {name} wallet{" "}
          <span className="font-mono">{shortAddress(address)}</span>
        </span>
      ) : null}
    </p>
  );
}
