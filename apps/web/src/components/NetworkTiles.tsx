import type { DepositNetworkChoice } from "@leaguefun/core";
import { cx } from "@leaguefun/ui";
import { ChainLogo } from "./ChainLogo";
import { AvailableSoon } from "./walletParts";

/**
 * One tile per network, with its logo. A network this box does not run stays
 * listed with the "Available soon" pill and cannot be picked. It is the
 * deposit dialog's first step.
 */
export function NetworkTiles({
  label,
  choices,
  onPick,
}: {
  /** The group's accessible name. */
  label: string;
  choices: readonly DepositNetworkChoice[];
  onPick: (choice: DepositNetworkChoice) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-2 text-xs text-text-muted uppercase tracking-wide">
        {label}
      </legend>
      {choices.map((choice) => (
        <NetworkTile key={choice.network.id} choice={choice} onPick={onPick} />
      ))}
    </fieldset>
  );
}

function NetworkTile({
  choice,
  onPick,
}: {
  choice: DepositNetworkChoice;
  onPick: (choice: DepositNetworkChoice) => void;
}) {
  const { network, available } = choice;
  return (
    <button
      type="button"
      data-network={network.id}
      // `aria-disabled`, not `disabled`: a screen reader still reaches the
      // tile and reads its "Available soon".
      aria-disabled={!available}
      onClick={() => {
        if (available) onPick(choice);
      }}
      className={cx(
        "flex min-h-14 w-full items-center gap-3 rounded-md border border-line p-3 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
        available
          ? "bg-surface-bright hover:border-accent"
          : "cursor-not-allowed bg-surface-bright/50",
      )}
    >
      <ChainLogo network={network.id} size="lg" decorative />
      <span
        className={cx(
          "flex-1 text-sm font-semibold",
          available ? "text-text" : "text-text-muted",
        )}
      >
        {network.label}
      </span>
      {available ? (
        <span aria-hidden="true" className="text-text-muted">
          ›
        </span>
      ) : (
        <AvailableSoon />
      )}
    </button>
  );
}
