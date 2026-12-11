import type { InputHTMLAttributes, ReactNode } from "react";
import { cx } from "./cx";
import { FieldShell } from "./FieldShell";

/**
 * Input — a labelled text field. `FieldShell` owns the label, the hint/error
 * message and the id wiring; this file owns the box around the input.
 *
 * The text is 16px because anything smaller makes iOS Safari zoom the viewport
 * on focus and strand the user mid-form. The 50px box clears the 44px touch
 * minimum.
 *
 * Field chrome comes from Figma's Input section (655:568), whose five states
 * agree on the box and differ only in the edge: a `bg-field` box, 10px radius
 * (`rounded-xs`), 20px horizontal padding, 50px tall, 16px/400 text. At rest
 * the border is white-50% (`border-field`), focused it is solid white
 * (`border-field-active`), and a field with a verdict takes the semantic
 * colour. Figma's rest edge is 0.5px, which no browser paints on a 1px grid,
 * so it rounds to 1px at the file's own colour — the lighter of the two
 * roundings, and the one that keeps the rest/active contrast visible.
 */
export interface InputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "className" | "id"> {
  label: string;
  /** Visually hide the label when the surrounding context already names it. */
  hideLabel?: boolean;
  /** Supporting text under the field. */
  hint?: string;
  /** When set, the field renders invalid and announces this message. */
  error?: string;
  /**
   * Leading adornment (an icon, a "$"). Named `leading` rather than `prefix`,
   * because `prefix` is a string-typed HTML attribute and shadowing it with a
   * ReactNode breaks the extends clause.
   */
  leading?: ReactNode;
}

export function Input({
  label,
  hideLabel = false,
  hint,
  error,
  leading,
  ...rest
}: InputProps) {
  return (
    <FieldShell label={label} hideLabel={hideLabel} hint={hint} error={error}>
      {({ id, describedBy, invalid }) => (
        <div
          className={cx(
            "flex items-center gap-2 rounded-xs border bg-field px-5 transition-colors",
            "focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent",
            error
              ? "border-danger"
              : "border-field-border focus-within:border-field-active",
          )}
        >
          {leading ? (
            <span aria-hidden="true" className="text-text-muted">
              {leading}
            </span>
          ) : null}
          <input
            id={id}
            aria-invalid={invalid}
            aria-describedby={describedBy}
            className="min-h-[50px] w-full bg-transparent text-base text-text outline-none placeholder:text-text-secondary disabled:cursor-not-allowed disabled:text-text-muted"
            {...rest}
          />
        </div>
      )}
    </FieldShell>
  );
}
