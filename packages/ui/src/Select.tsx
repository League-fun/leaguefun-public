import type { SelectHTMLAttributes } from "react";
import { cx } from "./cx";
import { FieldShell } from "./FieldShell";

/**
 * Select — a labelled native `<select>`. The box is the one `Input` draws,
 * from the same Figma spec: the file's default field carries a chevron, so the
 * select is the drawn specimen. Label, message and id wiring come from the
 * shared `FieldShell`.
 *
 * Field chrome comes from Figma's Input section (655:568), whose five states
 * agree on the box and differ only in the edge: a `bg-field` box, 10px radius
 * (`rounded-xs`), 20px horizontal padding, 50px tall, 16px/400 text. At rest
 * the border is white-50% (`border-field`), focused it is solid white
 * (`border-field-active`), and a field with a verdict takes the semantic
 * colour. Figma's rest edge is 0.5px, which no browser paints on a 1px grid,
 * so it rounds to 1px at the file's own colour — the lighter of the two
 * roundings, and the one that keeps the rest/active contrast visible.
 *
 * Native on purpose. A custom listbox needs its own focus management,
 * typeahead and virtual scrolling to match, and on mobile the OS picker is
 * more accessible and more familiar. A design the native control cannot serve
 * is a Sheet with a list in it, not a bespoke dropdown.
 */
export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps
  extends Omit<
    SelectHTMLAttributes<HTMLSelectElement>,
    "className" | "id" | "children"
  > {
  label: string;
  hideLabel?: boolean;
  options: readonly SelectOption[];
  hint?: string;
  error?: string;
  /** Rendered as a disabled first option — a prompt, not a real value. */
  placeholder?: string;
}

export function Select({
  label,
  hideLabel = false,
  options,
  hint,
  error,
  placeholder,
  ...rest
}: SelectProps) {
  return (
    <FieldShell label={label} hideLabel={hideLabel} hint={hint} error={error}>
      {({ id, describedBy, invalid }) => (
        <div className="relative">
          <select
            id={id}
            aria-invalid={invalid}
            aria-describedby={describedBy}
            className={cx(
              "min-h-[50px] w-full appearance-none rounded-xs border bg-field px-5 pr-12 text-base text-text",
              "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
              "disabled:cursor-not-allowed disabled:text-text-muted",
              error
                ? "border-danger"
                : "border-field-border focus-visible:border-field-active",
            )}
            {...rest}
          >
            {placeholder ? (
              <option value="" disabled>
                {placeholder}
              </option>
            ) : null}
            {options.map((option) => (
              <option
                key={option.value}
                value={option.value}
                disabled={option.disabled}
              >
                {option.label}
              </option>
            ))}
          </select>
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="pointer-events-none absolute top-1/2 right-5 size-6 -translate-y-1/2 text-text"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </div>
      )}
    </FieldShell>
  );
}
