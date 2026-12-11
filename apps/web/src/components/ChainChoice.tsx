import type { ChainInfo } from "@leaguefun/core";
import { cx } from "@leaguefun/ui";
import { ChainName, chainPillClass } from "./ChainName";

/**
 * One row of chain pills, one of which is picked: the pickers on the create
 * form and the PRO purchase. Callers hide it when the page is fixed to one
 * chain.
 */
export function ChainChoice({
  label,
  choices,
  value,
  onChange,
}: {
  /** The group's accessible name. */
  label: string;
  choices: readonly ChainInfo[];
  /** The selected chain key, or null before one is picked. */
  value: string | null;
  onChange: (key: string) => void;
}) {
  return (
    <fieldset className="flex flex-wrap justify-center gap-1.5 sm:gap-2">
      <legend className="sr-only">{label}</legend>
      {choices.map((chain) => {
        const selected = chain.key === value;
        return (
          <button
            key={chain.key}
            type="button"
            aria-pressed={selected}
            onClick={() => onChange(chain.key)}
            className={cx(
              chainPillClass(selected),
              "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
            )}
          >
            <ChainName chain={chain} />
          </button>
        );
      })}
    </fieldset>
  );
}
