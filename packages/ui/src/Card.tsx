import type { ReactNode } from "react";
import { cx } from "./cx";
import { glassSurface } from "./glass";

/**
 * Card — the standard surface: a glass panel with a hairline border, from
 * Figma's generic card specimen ("Card layout" 905:910) — the
 * `--lf-glass-card-deep` gradient as a liquid pane (`glassSurface.cardDeep`)
 * inside a 1px white-10% border.
 *
 * The backdrop filter makes this element the containing block for any `fixed`
 * descendant. `dialogPortal` handles that for Sheet/Modal/Overlay, so a dialog
 * inside a Card is fine; any other `position: fixed` child is still trapped by
 * the card's box.
 *
 * `padding="none"` is for children that reach the edge, such as a list of
 * full-bleed rows. `as` lets a card be an `<article>` in a feed or a `<li>` in
 * a list with no wrapper element, which keeps list semantics for screen
 * readers.
 */
const paddingClasses = {
  none: "",
  sm: "p-4",
  md: "p-5",
  lg: "p-6",
} as const;

export interface CardProps {
  title?: ReactNode;
  /** Right-aligned content in the header row (a badge, a link). */
  action?: ReactNode;
  children: ReactNode;
  padding?: keyof typeof paddingClasses;
  as?: "section" | "article" | "div" | "li";
  className?: string;
  /**
   * A DOM id, so a card can be an in-page anchor target for a deep link such
   * as `/leagues/:id#match-history`. Pair it with a `scroll-mt-*` class, or
   * the fixed 85px header covers the heading.
   */
  id?: string;
}

export function Card({
  title,
  action,
  children,
  padding = "lg",
  as: Component = "section",
  className,
  id,
}: CardProps) {
  return (
    <Component
      id={id}
      className={cx(
        "rounded-lg border border-line",
        glassSurface.cardDeep,
        paddingClasses[padding],
        className,
      )}
    >
      {title !== undefined || action !== undefined ? (
        <div
          className={cx(
            "mb-4 flex items-center justify-between gap-3",
            padding === "none" && "px-5 pt-5",
          )}
        >
          {title !== undefined ? (
            <h2 className="font-display text-lg font-semibold text-text">
              {title}
            </h2>
          ) : (
            <span />
          )}
          {action}
        </div>
      ) : null}
      {children}
    </Component>
  );
}
