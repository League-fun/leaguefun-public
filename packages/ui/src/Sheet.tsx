import { type ReactNode, useId } from "react";
import { cx } from "./cx";
import { DialogPortal } from "./dialogPortal";
import { glassSurface } from "./glass";
import { useDialogSurface } from "./useDialogSurface";

/**
 * Sheet — a bottom sheet on mobile that becomes a centered dialog at >=768px,
 * because on a phone a bottom sheet is reachable with a thumb and a centered
 * modal is not.
 *
 * The dialog behavior — role and label, Escape, scrim click, focus trap, focus
 * restoration, scroll lock — is `useDialogSurface`, shared with `Overlay`.
 * This file owns the chrome and the geometry and nothing else.
 *
 * The `fixed inset-0` layer goes through `DialogPortal`, which is what makes
 * "covers the viewport" true wherever the sheet was rendered. Read that file
 * before reaching for `position: fixed` near a glass surface.
 */

export type SheetPlacement =
  /** Thumb-anchored on mobile, centered dialog at >=768px. The default. */
  | "bottom"
  /** Centered at every breakpoint — see Modal. */
  | "center"
  /**
   * Thumb-anchored on mobile, a full-height right-edge rail at >=768px — the
   * notification panel. Same trap, scrim and semantics; geometry only.
   */
  | "right";

export interface SheetProps {
  open: boolean;
  onClose: () => void;
  /**
   * What the scrim and the header ✕ announce. "Close" is the default and is
   * true while `onClose` dismisses the sheet. A caller whose `onClose`
   * navigates instead has to say where it goes: a screen-reader user who hears
   * "Close" and lands on another page got a surprise, not a dismissal.
   */
  closeLabel?: string;
  /**
   * Required: a dialog without an accessible name is unusable non-visually.
   * A `ReactNode` is accepted so a caller can pin something beside the words
   * (the notification panel's unread-count pill, Figma 905:1486) without a
   * second header implementation. It still labels the dialog through
   * `aria-labelledby`.
   */
  title: ReactNode;
  /** Optional supporting line under the title. */
  description?: string;
  children: ReactNode;
  /** Pinned to the bottom, above the safe area — where actions belong. */
  footer?: ReactNode;
  placement?: SheetPlacement;
  /**
   * Opts the panel into the purple wash (`glassSurface.modal`, Figma's
   * "Modale base" 655:698) instead of the deep shell tint
   * (`glassSurface.shell`). A mutually-exclusive swap, not an appended
   * class: Tailwind utility precedence comes from where a rule lands in the
   * compiled stylesheet, not from JSX class order, so two competing `bg-*`
   * utilities on one element cannot be made to win reliably.
   */
  glass?: boolean;
  /** A centered dialog for a long form: 768px wide from `md` instead of 512px. */
  wide?: boolean;
}

export function Sheet({
  open,
  onClose,
  closeLabel = "Close",
  title,
  description,
  children,
  footer,
  placement = "bottom",
  wide = false,
  glass = false,
}: SheetProps) {
  const panelRef = useDialogSurface({ open, onClose });
  // `useId`, not a literal: a Sheet can open over another Sheet, and two
  // dialogs sharing one id make `aria-labelledby` resolve the outer one's
  // title instead of the top one's.
  const generatedTitleId = useId();
  const generatedDescriptionId = useId();

  if (!open) return null;

  const titleId = generatedTitleId;
  const descriptionId = description ? generatedDescriptionId : undefined;

  return (
    <DialogPortal>
      <div
        className={cx(
          "fixed inset-0 z-50 flex",
          placement === "center" && "items-center justify-center p-4",
          placement === "bottom" && "items-end justify-center md:items-center",
          placement === "right" &&
            "items-end justify-center md:items-stretch md:justify-end",
        )}
      >
        {/* Scrim. A button, not a div, so it is reachable and announced. The
            blur is what makes the page read as BEHIND the sheet rather than
            merely darker. */}
        <button
          type="button"
          aria-label={closeLabel}
          onClick={onClose}
          className="absolute inset-0 size-full animate-(--lf-anim-fade-in) cursor-default bg-bg-deep/80 backdrop-blur-[2px]"
        />
        <div
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={descriptionId}
          tabIndex={-1}
          className={cx(
            "relative flex w-full flex-col border border-line",
            // Two panes, not a pane and a flat fill: the dialog is glass
            // either way, and `glass` picks the purple wash over the deep
            // shell tint.
            glass ? glassSurface.modal : glassSurface.shell,
            // Entrance: a bottom sheet rises from the thumb, a centered dialog
            // settles into place, the rail slides in from its edge. The
            // recipes are in apps/web's index.css.
            placement === "center" &&
              cx(
                "max-h-[90dvh] animate-(--lf-anim-rise-in) rounded-lg",
                wide ? "md:max-w-3xl" : "md:max-w-lg",
              ),
            // Safe area: without it, a bottom-anchored sheet's edge sits under
            // a notched phone's home indicator.
            placement === "bottom" &&
              "max-h-[90dvh] animate-(--lf-anim-sheet-up) rounded-t-lg pb-[var(--lf-safe-bottom)] md:max-w-lg md:animate-(--lf-anim-rise-in) md:rounded-lg",
            // The right rail squares off against the screen edge, so only its
            // left corners round.
            placement === "right" &&
              "max-h-[90dvh] animate-(--lf-anim-sheet-up) rounded-t-lg pb-[var(--lf-safe-bottom)] md:max-h-none md:h-full md:w-[420px] md:max-w-[85vw] md:animate-(--lf-anim-slide-in-right) md:rounded-l-lg md:rounded-tr-none md:border-y-0 md:border-r-0 md:pb-[var(--lf-safe-bottom)] md:pt-[var(--lf-safe-top)]",
          )}
        >
          {/* Grab handle. The right rail is still a bottom sheet under md, so
              it gets one too. */}
          {placement === "bottom" || placement === "right" ? (
            <div className="flex justify-center pt-3 md:hidden">
              <span
                aria-hidden="true"
                className="h-1 w-10 rounded-full bg-line-strong"
              />
            </div>
          ) : null}

          <header className="flex items-start justify-between gap-4 px-5 pt-4 pb-3">
            <div className="min-w-0">
              <h2
                id={titleId}
                className="font-display text-lg font-semibold text-text"
              >
                {title}
              </h2>
              {description ? (
                <p id={descriptionId} className="mt-1 text-sm text-text-muted">
                  {description}
                </p>
              ) : null}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label={closeLabel}
              className="-mr-2 -mt-1 inline-flex size-11 shrink-0 items-center justify-center rounded-md text-text-muted hover:bg-surface-bright hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                className="size-5"
              >
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </header>

          <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5">
            {children}
          </div>

          {footer ? (
            <div
              data-slot="sheet-footer"
              className="border-t border-line px-5 py-4"
            >
              {footer}
            </div>
          ) : null}
        </div>
      </div>
    </DialogPortal>
  );
}
