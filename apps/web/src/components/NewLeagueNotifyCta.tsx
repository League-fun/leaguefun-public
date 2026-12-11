import { Button } from "@leaguefun/ui";
import { useState } from "react";
import { useWebPush } from "../hooks/useWebPush";

/**
 * "Get notified" under an empty Upcoming section.
 *
 * A player who finds no open league has one useful next step: hear about the
 * next one. `league_published` push does that, so the empty state offers it.
 *
 * Renders nothing when a button cannot help: push is unavailable (signed out,
 * no VAPID key, unsupported browser, Farcaster host), this browser already
 * holds a subscription, or permission is `denied`. Only browser settings undo
 * a denial.
 *
 * Unlike `WebPushPrompt`, it ignores `pushPromptStore`'s decline flag. That
 * flag stops an unasked prompt from nagging. Here the player asks by pressing
 * the button.
 */
export function NewLeagueNotifyCta() {
  const push = useWebPush();
  const [enabled, setEnabled] = useState(false);

  if (enabled) {
    return (
      <p
        data-testid="new-league-notify-confirmation"
        className="text-sm text-success"
      >
        Done. We'll notify you when a new league opens.
      </p>
    );
  }

  if (!push.available || push.loading || push.subscribed || push.blocked) {
    return null;
  }

  const accept = async () => {
    if (!(await push.enable())) return;
    // The player asked for new-league alerts by name. A device subscription
    // alone sends nothing if they switched this type off in settings earlier.
    const leaguePublished = push.preferences.find(
      (p) => p.type === "league_published",
    );
    if (leaguePublished && !leaguePublished.pushEnabled) {
      push.setPreference("league_published", true);
    }
    setEnabled(true);
  };

  return (
    <div className="flex flex-col items-center gap-2">
      <Button variant="brand" onClick={() => void accept()} loading={push.busy}>
        {push.busy ? "Enabling…" : "Get notified"}
      </Button>
      {push.error ? (
        <p role="alert" className="max-w-md text-xs text-danger">
          {push.error}
        </p>
      ) : null}
    </div>
  );
}
