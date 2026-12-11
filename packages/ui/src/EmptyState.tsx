import type { ReactNode } from "react";

export interface EmptyStateProps {
  title: string;
  description?: string;
  /** Optional call to action (typically a Button). */
  action?: ReactNode;
}

/**
 * The box grows with the screen. At `p-6` and 14px on a 1190px column the
 * message reads as a footnote; the wider padding and the capped line length
 * keep it a sentence the eye lands on.
 */
export function EmptyState({ title, description, action }: EmptyStateProps) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-md border border-dashed border-line p-6 text-center sm:gap-2.5 sm:p-10">
      <p className="text-sm font-semibold text-text sm:text-base">{title}</p>
      {description ? (
        <p className="max-w-md text-sm text-text-muted">{description}</p>
      ) : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}
