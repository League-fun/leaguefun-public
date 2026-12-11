import type { ReactNode } from "react";
import { useCallback, useRef } from "react";
import { cx } from "./cx";

/**
 * Tabs — a horizontal filter/segment control, following the WAI-ARIA tabs
 * pattern with manual activation: arrow keys move focus, Enter or Space
 * selects. Automatic activation refetches on every arrow press, which on the
 * leagues dashboard is a request per keystroke.
 *
 * The strip scrolls horizontally on narrow screens rather than wrapping or
 * shrinking below the 44px touch target.
 */

export interface TabItem<T extends string> {
  value: T;
  label: string;
  /** Optional count shown as a trailing pill (e.g. how many leagues match). */
  count?: number;
}

export interface TabsProps<T extends string> {
  items: readonly TabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Names the tablist for assistive tech. */
  label: string;
  className?: string;
}

export function Tabs<T extends string>({
  items,
  value,
  onChange,
  label,
  className,
}: TabsProps<T>) {
  const listRef = useRef<HTMLDivElement>(null);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
      const lastIndex = items.length - 1;
      let nextIndex: number | null = null;

      switch (event.key) {
        case "ArrowRight":
          nextIndex = index === lastIndex ? 0 : index + 1;
          break;
        case "ArrowLeft":
          nextIndex = index === 0 ? lastIndex : index - 1;
          break;
        case "Home":
          nextIndex = 0;
          break;
        case "End":
          nextIndex = lastIndex;
          break;
        default:
          return;
      }

      event.preventDefault();
      const tabs =
        listRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
      tabs?.[nextIndex]?.focus();
    },
    [items.length],
  );

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={label}
      className={cx(
        // The -mx/px pair lets the strip bleed to the screen edge while
        // keeping the first and last tab clear of it.
        "-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        "sm:mx-0 sm:px-0",
        className,
      )}
    >
      {items.map((item, index) => {
        const selected = item.value === value;
        return (
          <button
            key={item.value}
            type="button"
            role="tab"
            id={`tab-${item.value}`}
            aria-selected={selected}
            aria-controls={`tabpanel-${item.value}`}
            // Roving tabindex: one stop for the whole group.
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(item.value)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={cx(
              // Both states carry the border, transparent when selected, so
              // switching tabs never shifts the strip by two pixels.
              "inline-flex min-h-11 shrink-0 items-center gap-2 rounded-full border px-4 text-sm font-semibold transition-colors",
              "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
              selected
                ? "border-transparent bg-accent text-text-inverse"
                : // An unselected tab is Figma's "Secondary" pill, edge and
                  // all (`border-button-edge`, the ghost Button's opaque white
                  // rim). A fill-only pill on a glass background reads as a
                  // shadow rather than as a control.
                  "border-button-edge bg-surface text-text-secondary hover:bg-surface-bright hover:text-text",
            )}
          >
            {item.label}
            {item.count !== undefined ? (
              <span
                className={cx(
                  "rounded-full px-1.5 py-0.5 text-xs font-bold tabular-nums",
                  selected
                    ? "bg-text-inverse/15 text-text-inverse"
                    : "bg-surface-bright text-text-muted",
                )}
              >
                {item.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export interface TabPanelProps {
  /** Must match the selected tab's value. */
  value: string;
  children: ReactNode;
}

/**
 * Not focusable. The APG makes a tabpanel a tab stop only when it contains
 * nothing focusable; every panel here holds links and buttons, so a tabIndex
 * would insert a dead stop before them.
 */
export function TabPanel({ value, children }: TabPanelProps) {
  return (
    <div
      role="tabpanel"
      id={`tabpanel-${value}`}
      aria-labelledby={`tab-${value}`}
      // A panel mounts when its tab is chosen, so the fade is the switch.
      className="animate-(--lf-anim-fade-in)"
    >
      {children}
    </div>
  );
}
