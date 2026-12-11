import type { ReactNode } from "react";
import { useId } from "react";
import { cx } from "./cx";

/**
 * FieldShell — the label / control / message frame a form field draws, and the
 * accessibility wiring that connects the three: the generated id and the
 * `htmlFor` / `aria-describedby` / `aria-invalid` links between them. One
 * implementation, because an a11y bug fixed in one copy and not the other is
 * invisible until somebody navigates the form with a screen reader.
 *
 * The control arrives as a render prop rather than plain children because it
 * needs those generated ids.
 *
 * The field's own border and focus classes stay in the callers. `Input` draws
 * its edge on a wrapper div and reacts to `focus-within`; `Select` draws it on
 * the control and reacts to `focus-visible`. Tailwind extracts class names by
 * scanning source text, so both variants must appear literally where they are
 * used.
 */
/** Not exported: knip fails the build on an export nobody imports. */
interface FieldWiring {
  /** Goes on the control; the label's `htmlFor` already points here. */
  id: string;
  /** Goes on the control as `aria-describedby`. */
  describedBy: string | undefined;
  /** `true` or absent — never `false`, which would be a rendered attribute. */
  invalid: true | undefined;
}

export interface FieldShellProps {
  /**
   * Required, rather than falling back to a placeholder: a placeholder
   * disappears the moment the user types, which is when they need to know what
   * the field is.
   */
  label: string;
  /** Visually hide the label when the surrounding context already names it. */
  hideLabel?: boolean;
  /** Supporting text under the field. */
  hint?: string;
  /** When set, the field renders invalid and announces this message. */
  error?: string;
  children: (field: FieldWiring) => ReactNode;
}

export function FieldShell({
  label,
  hideLabel = false,
  hint,
  error,
  children,
}: FieldShellProps) {
  const id = useId();

  // One decision drives both the rendered message and `aria-describedby`.
  // Computed separately they can disagree, and a field with both a hint and an
  // error then points a screen reader at a hint element that was never
  // rendered: it announces nothing, and the caller cannot tell.
  const message = error
    ? { id: `${id}-error`, text: error, isError: true }
    : hint
      ? { id: `${id}-hint`, text: hint, isError: false }
      : null;

  return (
    <div className="flex flex-col gap-1.5">
      <label
        htmlFor={id}
        className={cx(
          "text-sm font-medium text-text-secondary",
          hideLabel && "sr-only",
        )}
      >
        {label}
      </label>
      {children({
        id,
        describedBy: message?.id,
        invalid: error ? true : undefined,
      })}
      {message ? (
        // Both class strings are written in full rather than composed, because
        // Tailwind extracts class names by scanning source text.
        <p
          id={message.id}
          role={message.isError ? "alert" : undefined}
          className={
            message.isError ? "text-xs text-danger" : "text-xs text-text-muted"
          }
        >
          {message.text}
        </p>
      ) : null}
    </div>
  );
}
