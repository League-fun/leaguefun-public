import type { ReactNode } from "react";
import { cx } from "./cx";
import { Title } from "./Title";

/**
 * A section's heading row: an icon tile, the title, an optional chip, a
 * one-line subtitle and an optional action on the right.
 *
 * The subtitle wraps under the title below `md`, because the row holds the
 * title and the action only at 320px.
 */

const tileClasses = {
  accent: "bg-accent text-text-inverse shadow-tile",
  violet: "bg-violet text-text shadow-glow",
  neutral: "bg-text/10 text-text",
  /** A live section: the accent as a pulse, not a fill. */
  live: "bg-accent-soft text-accent shadow-tile",
} as const;

export type SectionHeaderTone = keyof typeof tileClasses;

export interface SectionHeaderProps {
  title: ReactNode;
  /** A 20px glyph in `currentColor`. */
  icon?: ReactNode;
  tone?: SectionHeaderTone;
  /** A short status beside the title, such as "Open for entries". */
  chip?: ReactNode;
  subtitle?: ReactNode;
  action?: ReactNode;
  as?: "h1" | "h2" | "h3";
  className?: string;
}

export function SectionHeader({
  title,
  icon,
  tone = "accent",
  chip,
  subtitle,
  action,
  as = "h2",
  className,
}: SectionHeaderProps) {
  return (
    <div
      className={cx(
        "flex flex-wrap items-center justify-between gap-x-4 gap-y-2",
        className,
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        {icon ? (
          <span
            aria-hidden="true"
            className={cx(
              "flex size-9 shrink-0 items-center justify-center rounded-xs [&>svg]:size-5",
              tileClasses[tone],
            )}
          >
            {icon}
          </span>
        ) : null}
        <Title as={as} level="section">
          {title}
        </Title>
        {chip ? (
          <span className="rounded-full bg-accent-soft px-2.5 py-1 text-xs font-semibold text-accent">
            {chip}
          </span>
        ) : null}
        {subtitle ? (
          <p className="w-full text-sm text-text-muted md:w-auto">{subtitle}</p>
        ) : null}
      </div>
      {action}
    </div>
  );
}
