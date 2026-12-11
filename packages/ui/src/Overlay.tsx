import type { ReactNode } from "react";
import { cx } from "./cx";
import { DialogPortal } from "./dialogPortal";
import { glassSurface } from "./glass";
import { useDialogSurface } from "./useDialogSurface";

/**
 * Overlay — a near-full-viewport panel that holds a whole screen, floating
 * over whatever the user was already looking at. `Sheet` is the wrong shape
 * for that: it is a `max-w-lg` confirm surface with its own `<h2>`, so a page
 * inside it would be both too narrow and titled twice.
 *
 * The geometry differs and the semantics are identical: scrim, focus trap,
 * Escape, scroll lock and focus restoration are `useDialogSurface`, and the
 * `fixed` layer goes out through `DialogPortal`. This file is chrome.
 *
 * The accessible name comes from `label` rather than a rendered heading,
 * because the screen inside brings its own `<h1>`. An `aria-label` over a
 * visible `<h1>` announces once; Sheet's `aria-labelledby` header would
 * announce the title twice.
 */
export interface OverlayProps {
  open: boolean;
  onClose: () => void;
  /**
   * Accessible name for the dialog — what a screen reader announces on open.
   * Required for the same reason Sheet requires `title`.
   */
  label: string;
  /**
   * Identifies the screen inside. When it changes, the scroll container is
   * rebuilt and the panel starts at the top again. The overlay itself stays
   * mounted across that change, because a remount would hand focus back to the
   * document body on close instead of to whatever opened it — so without this
   * key the scroll position carries over from the previous screen.
   */
  scrollKey?: string;
  children: ReactNode;
}

export function Overlay({
  open,
  onClose,
  label,
  scrollKey,
  children,
}: OverlayProps) {
  const panelRef = useDialogSurface({ open, onClose });

  if (!open) return null;

  return (
    <DialogPortal>
      <div className="fixed inset-0 z-50 flex items-stretch justify-center p-3 sm:p-4 lg:p-6">
        {/* Scrim. A button, not a div, so it is reachable and announced. */}
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          className="absolute inset-0 size-full animate-(--lf-anim-fade-in) cursor-default bg-bg-deep/80 backdrop-blur-[2px]"
        />
        <div
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-label={label}
          tabIndex={-1}
          className={cx(
            "relative flex h-full w-full max-w-[1240px] flex-col overflow-hidden",
            "animate-(--lf-anim-rise-in) rounded-lg border border-line",
            glassSurface.shell,
            // `contain: paint` makes this panel the containing block for its
            // position:fixed descendants. The draft screen pins its join bar
            // with `fixed` so the bar clears the mobile tab bar; without
            // containment that bar pins to the viewport, behind the scrim and
            // outside the panel it belongs to. Fixing it here means no screen
            // has to know it might be inside an overlay.
            //
            // This is the hazard `dialogPortal` routes around, kept on
            // purpose: a Sheet opened inside this panel is nested, so it stays
            // in place and inherits the containment, and a top-level dialog
            // never sees it.
            "[contain:paint]",
          )}
        >
          <div className="flex shrink-0 justify-end px-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="inline-flex size-11 shrink-0 items-center justify-center rounded-md text-text-muted hover:bg-surface-bright hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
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
          </div>

          {/* The screen's own scroll container. It matches the app shell's
              gutters, so one component renders in both presentations with no
              overlay-specific styling. Keyed by the screen: a fresh element
              starts at scrollTop 0, so the key is the scroll reset. */}
          <div
            key={scrollKey}
            /* [--lf-sticky-top:0px]: a sticky child in this scrollport has
               nothing above it but the panel edge, so it must not carry the
               app header's offset the way a routed page's does. The screens
               here do not know which presentation they are in; apps/web
               index.css holds the default. */
            className="min-h-0 flex-1 overflow-y-auto px-3 pb-5 [--lf-sticky-top:0px] sm:px-4 md:px-6"
          >
            {children}
          </div>
        </div>
      </div>
    </DialogPortal>
  );
}
