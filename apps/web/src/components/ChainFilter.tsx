import type { ChainInfo } from "@leaguefun/core";
import { cx } from "@leaguefun/ui";
import { ChainName, chainPillClass } from "./ChainName";

/**
 * One checkbox per chain for the league list. No box checked shows every
 * chain, so the player never empties the list by accident.
 */
export function ChainFilter({
  label,
  choices,
  value,
  onChange,
}: {
  /** The group's accessible name. */
  label: string;
  choices: readonly ChainInfo[];
  /** The checked chain keys. */
  value: readonly string[];
  onChange: (keys: string[]) => void;
}) {
  return (
    <fieldset className="flex flex-wrap justify-center gap-1.5 sm:gap-2">
      <legend className="sr-only">{label}</legend>
      {choices.map((chain) => {
        const checked = value.includes(chain.key);
        return (
          <label
            key={chain.key}
            className={cx(
              chainPillClass(checked),
              "cursor-pointer gap-2 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent",
            )}
          >
            {/* The native box is drawn by the system and ignores the tokens,
                so the input is invisible and the tick is drawn beside it. */}
            <span className="relative flex size-4 shrink-0 items-center justify-center">
              <input
                type="checkbox"
                checked={checked}
                onChange={() =>
                  onChange(
                    checked
                      ? value.filter((key) => key !== chain.key)
                      : [...value, chain.key],
                  )
                }
                className="peer absolute inset-0 size-full cursor-pointer appearance-none rounded-[5px] border border-current opacity-60 outline-none checked:opacity-100"
              />
              <svg
                aria-hidden="true"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.25"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="pointer-events-none relative hidden size-3 peer-checked:block"
              >
                <path d="m3.5 8.5 3 3 6-7" />
              </svg>
            </span>
            <ChainName chain={chain} />
          </label>
        );
      })}
    </fieldset>
  );
}
