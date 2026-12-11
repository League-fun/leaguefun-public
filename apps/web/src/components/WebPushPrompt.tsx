import { Button, cx, glassSurface } from "@leaguefun/ui";
import { useState } from "react";
import { Link } from "react-router";
import { useWebPush } from "../hooks/useWebPush";
import { pushPromptStore } from "../lib/pushPromptStore";

/**
 * "Want to know how it goes?" — asked once, right after a player joins a
 * league.
 *
 * `Notification.requestPermission()` is one-shot per origin in practice:
 * browsers suppress future prompts for a site whose prompt gets dismissed
 * reflexively, which is what a prompt on page load earns. Asking right after a
 * paid join means the answer is informed either way.
 *
 * Renders nothing unless every precondition holds — configured, supported,
 * undecided, not previously declined — so the join sheet includes it
 * unconditionally. Once declined it never appears again;
 * /settings/notifications is the permanent control that makes that fair.
 */
export function WebPushPrompt() {
  const push = useWebPush();
  const [declined, setDeclined] = useState(() => pushPromptStore.hasDeclined());
  const [enabled, setEnabled] = useState(false);

  if (enabled) {
    return (
      <p
        data-testid="web-push-enabled-confirmation"
        className="rounded-xl border border-success/40 bg-success/10 px-3 py-2 text-xs text-success"
      >
        Done. We'll let you know how each round goes and when this league
        settles.
      </p>
    );
  }

  // `permission !== "default"` covers granted (nothing to ask) and denied,
  // which only browser settings can undo — a prompt here could not work.
  if (
    !push.available ||
    push.loading ||
    declined ||
    push.permission !== "default"
  ) {
    return null;
  }

  const decline = () => {
    pushPromptStore.markDeclined();
    setDeclined(true);
  };

  const accept = async () => {
    const ok = await push.enable();
    if (ok) {
      setEnabled(true);
      return;
    }
    // A refusal is a refusal however it arrived — prompt dismissed, permission
    // denied, push service unreachable. Asking again here shows the same
    // nothing.
    pushPromptStore.markDeclined();
    setDeclined(true);
  };

  return (
    <div
      data-testid="web-push-prompt"
      className={cx(
        "flex flex-col gap-3 rounded-xl border border-line px-3 py-3",
        glassSurface.cardDeep,
      )}
    >
      <p className="text-xs text-text-secondary">
        Get a notification when each round is scored and when this league
        settles — even with the app closed.
      </p>
      {/* The only things to press here, so both are full-height touch targets
          rather than the 36px `sm` used inside larger rows. */}
      <div className="flex items-center gap-2">
        <Button
          variant="ghost"
          fullWidth
          onClick={decline}
          disabled={push.busy}
        >
          No thanks
        </Button>
        <Button
          variant="brand"
          fullWidth
          onClick={() => void accept()}
          loading={push.busy}
        >
          {push.busy ? "Enabling…" : "Notify me"}
        </Button>
      </div>
      <p className="text-[11px] text-text-muted">
        You can change this any time in{" "}
        <Link
          to="/settings/notifications"
          className="underline underline-offset-2 hover:text-text-secondary"
        >
          notification settings
        </Link>
        .
      </p>
    </div>
  );
}
