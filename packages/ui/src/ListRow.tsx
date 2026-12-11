import type { ReactNode } from "react";
import { cx } from "./cx";

/**
 * ListRow — leading / content / trailing, the shape of almost every list on a
 * phone.
 *
 * The whole row is the target when `onClick` or `href` is given, because a
 * 44px chevron at the end of a row is a worse target than the row itself. It
 * renders as a real `<button>` or `<a>`, never a div with a click handler,
 * which keyboard and screen-reader users cannot reach.
 */
export interface ListRowProps {
  /** Avatar, rank number, icon. */
  leading?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  /** Value, badge, chevron. */
  trailing?: ReactNode;
  onClick?: () => void;
  href?: string;
  /** Marks the row as the current user / selected item. */
  highlighted?: boolean;
  /**
   * Cross-axis alignment of `leading`/`trailing` against the title+subtitle
   * column. "center" (default, every existing caller) centers them across
   * BOTH lines. "end" bottom-aligns them with the subtitle line instead — for
   * a row like league-detail standings, whose subtitle is a full second row
   * of coin icons rather than a line of text, "center" leaves the leading
   * avatar floating between the name and the icons rather than sitting on
   * either.
   */
  align?: "center" | "end";
  /**
   * "clip" (default, every existing caller) wraps `title` in `truncate` —
   * built for a plain text title, which is what a bare string needs to
   * ellipsize. "visible" drops that wrapper's `overflow: hidden` instead,
   * for a `title` that is itself a rich row (name + badge + icons) doing its
   * own truncation on just its name span: `truncate` on the ancestor clips
   * nothing useful there (a flex child doesn't ellipsize from a parent's
   * overflow), and it silently clipped a badge's own glow — a box-shadow
   * bleeding past a sibling, past the title's own text-line height.
   */
  titleOverflow?: "clip" | "visible";
  className?: string;
}

export function ListRow({
  leading,
  title,
  subtitle,
  trailing,
  onClick,
  href,
  highlighted = false,
  align = "center",
  titleOverflow = "clip",
  className,
}: ListRowProps) {
  const interactive = Boolean(onClick || href);

  const content = (
    <>
      {leading ? <span className="shrink-0">{leading}</span> : null}
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span
          // Named so a browser test can measure the title's width — the
          // thing a row loses first when its trailing block grows.
          data-slot="list-row-title"
          className={cx(
            "text-sm font-semibold text-text",
            titleOverflow === "clip" && "truncate",
          )}
        >
          {title}
        </span>
        {subtitle ? (
          <span className="truncate text-xs text-text-muted">{subtitle}</span>
        ) : null}
      </span>
      {trailing ? (
        <span className="shrink-0 text-right text-sm text-text-secondary">
          {trailing}
        </span>
      ) : null}
    </>
  );

  const classes = cx(
    "flex w-full min-h-14 gap-3 rounded-md px-3 py-2 transition-colors",
    align === "end" ? "items-end" : "items-center",
    highlighted ? "bg-accent-soft" : "bg-transparent",
    interactive &&
      "hover:bg-surface-bright focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
    className,
  );

  if (href) {
    return (
      <a href={href} className={classes}>
        {content}
      </a>
    );
  }
  if (onClick) {
    return (
      <button type="button" onClick={onClick} className={classes}>
        {content}
      </button>
    );
  }
  return <div className={classes}>{content}</div>;
}
