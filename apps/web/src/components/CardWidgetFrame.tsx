import type { CardWidget } from "@leaguefun/core";
import { Button, Spinner } from "@leaguefun/ui";
import { useEffect, useRef, useState } from "react";
import { loadCardWidget } from "../lib/cardWidget";

/** The widget's word is a hint: the caller reads the result from the API. */
const SETTLED = new Set([
  "fulfillment_processing",
  "fulfillment_complete",
  "rejected",
]);

/**
 * Mounted inline, not in its own dialog: it renders inside `DepositModal`, and
 * a nested dialog is not portalled, so it would be clipped to that panel.
 */
export function CardWidgetFrame({
  widget,
  onClose,
  onSettled,
  onFallback,
}: {
  widget: CardWidget;
  onClose: () => void;
  onSettled: () => void;
  /** Opens Aurea's hosted page. */
  onFallback: () => void;
}) {
  const target = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const settled = useRef(onSettled);
  settled.current = onSettled;

  // DOM lifecycle, not data fetching: the provider mounts its own iframe here.
  useEffect(() => {
    let live = true;
    target.current?.scrollIntoView?.({ block: "start" });
    loadCardWidget()
      .then((factory) => {
        if (!live || !target.current) return;
        factory(widget.publishableKey)
          .createSession({
            clientSecret: widget.clientSecret,
            appearance: { theme: "dark" },
          })
          .addEventListener("onramp_session_updated", (event) => {
            if (live && SETTLED.has(event.payload.session.status))
              settled.current();
          })
          .mount(target.current);
        setState("ready");
      })
      .catch(() => {
        if (live) setState("failed");
      });
    return () => {
      live = false;
    };
  }, [widget]);

  return (
    <section aria-label="Pay by card" className="mt-3 flex flex-col gap-3">
      {state === "loading" ? (
        <div className="flex min-h-24 items-center justify-center">
          <Spinner label="Loading the payment form" />
        </div>
      ) : null}
      {state === "failed" ? (
        <p className="text-sm text-text-secondary" role="alert">
          The payment form could not load here.
        </p>
      ) : null}
      {/* The provider's iframe URL carries the client secret, so session
          replay must not record it. The provider also sets an inline
          `min-width: 320px` on the iframe, but the deposit dialog's column is
          286px wide at 390px. The mount takes the card's own padding (`p-4`
          in `CardPurchasePanel`). The `!important` rule outranks the inline
          minimum, so the form fits the column at any width. */}
      <div
        ref={target}
        className="-mx-4 min-h-0 [&_iframe]:min-w-0!"
        data-replay-block
        data-testid="card-widget"
      />
      <Button
        fullWidth
        variant={state === "failed" ? "primary" : "ghost"}
        onClick={onFallback}
      >
        Open the payment page instead
      </Button>
      <Button fullWidth variant="ghost" onClick={onClose}>
        Close payment form
      </Button>
    </section>
  );
}
