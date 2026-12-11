import { DEPOSIT_NETWORKS, type DepositNetworkId } from "@leaguefun/core";
import { cx } from "@leaguefun/ui";
import { useId } from "react";

const SIZES = { sm: "size-4", md: "size-5", lg: "size-7" } as const;

/**
 * The chain's own logo, from its brand kit, colored by the chain tokens. The
 * one way the app marks a chain beside an address, a balance or a chain name.
 *
 * It names the chain to a screen reader. Pass `decorative` where the chain's
 * name is already text beside it, so the name is not read twice.
 */
export function ChainLogo({
  network,
  size = "sm",
  decorative = false,
  className,
}: {
  network: DepositNetworkId;
  size?: keyof typeof SIZES;
  decorative?: boolean;
  className?: string;
}) {
  const label =
    DEPOSIT_NETWORKS.find((entry) => entry.id === network)?.label ?? network;
  const a11y = decorative
    ? ({ "aria-hidden": true } as const)
    : ({ role: "img", "aria-label": label } as const);
  return (
    <span
      {...a11y}
      data-chain-logo={network}
      className={cx("inline-flex shrink-0", SIZES[size], className)}
    >
      {network === "solana" ? <SolanaMark /> : <BaseMark />}
    </span>
  );
}

function BaseMark() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 111 111"
      className="size-full fill-chain-base"
    >
      <path d="M54.921 110.034C85.359 110.034 110.034 85.402 110.034 55.017C110.034 24.6319 85.359 0 54.921 0C26.0432 0 2.35281 22.1714 0 50.3923H72.8467V59.6416H0C2.35281 87.8625 26.0432 110.034 54.921 110.034Z" />
    </svg>
  );
}

function SolanaMark() {
  // One gradient id per logo: a page shows several, and a hidden one with a
  // shared id breaks the others' fill in Chrome.
  // React's ids carry characters a url() fragment may not keep.
  const id = `solana-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  return (
    <svg aria-hidden="true" viewBox="0 0 398 312" className="size-full">
      <defs>
        <linearGradient id={id} x1="0" y1="1" x2="1" y2="0">
          <stop offset="0" className="[stop-color:var(--lf-chain-solana-0)]" />
          <stop offset="1" className="[stop-color:var(--lf-chain-solana-1)]" />
        </linearGradient>
      </defs>
      <g fill={`url(#${id})`}>
        <path d="M64.6 237.9c2.4-2.4 5.7-3.8 9.2-3.8h317.4c5.8 0 8.7 7 4.6 11.1l-62.7 62.7c-2.4 2.4-5.7 3.8-9.2 3.8H6.5c-5.8 0-8.7-7-4.6-11.1l62.7-62.7z" />
        <path d="M64.6 3.8C67.1 1.4 70.4 0 73.8 0h317.4c5.8 0 8.7 7 4.6 11.1l-62.7 62.7c-2.4 2.4-5.7 3.8-9.2 3.8H6.5c-5.8 0-8.7-7-4.6-11.1L64.6 3.8z" />
        <path d="M333.1 120.1c-2.4-2.4-5.7-3.8-9.2-3.8H6.5c-5.8 0-8.7 7-4.6 11.1l62.7 62.7c2.4 2.4 5.7 3.8 9.2 3.8h317.4c5.8 0 8.7-7 4.6-11.1l-62.7-62.7z" />
      </g>
    </svg>
  );
}
