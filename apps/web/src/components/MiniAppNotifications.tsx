import { Badge, Button, Card, cx, glassSurface } from "@leaguefun/ui";
import { useMiniAppNotifications } from "../hooks/useMiniAppNotifications";

/**
 * The two places League.fun asks a Farcaster player to let us notify them.
 *
 * Both render nothing outside a mini app host, so no caller needs to know about
 * Farcaster: on web they are zero pixels and zero requests.
 *
 * `AddMiniAppPrompt` is opportunistic and never reappears once declined.
 * `MiniAppNotificationSetting` is permanent and never interrupts, which is what
 * makes the first one's "never again" fair.
 */

/**
 * Post-join: "want to know when it finishes?"
 *
 * In the join sheet's success state on purpose. Prompting on load trains
 * players to dismiss the client's add-sheet reflexively, after which the app
 * can never be added at all.
 */
export function AddMiniAppPrompt() {
  const notifications = useMiniAppNotifications();

  if (notifications.outcome === "added") {
    return (
      <p
        data-testid="miniapp-added-confirmation"
        className="rounded-xl border border-success/40 bg-success/10 px-3 py-2 text-xs text-success"
      >
        Added. We'll ping you here when this league settles.
      </p>
    );
  }

  // `invalid_manifest` is our failure (an unsigned or mismatched
  // accountAssociation) and already logged, so it says nothing to the player.
  if (!notifications.shouldPrompt) return null;

  return (
    <div
      data-testid="miniapp-add-prompt"
      className={cx(
        "flex flex-col gap-3 rounded-xl border border-line px-3 py-3",
        glassSurface.cardDeep,
      )}
    >
      <p className="text-xs text-text-secondary">
        Add League.fun to get a ping when this league settles and your prize is
        claimable.
      </p>
      {/* The only things to press here, so both are full-height touch targets
          rather than the 36px `sm` used inside larger rows. */}
      <div className="flex items-center gap-2">
        <Button
          variant="ghost"
          fullWidth
          onClick={notifications.decline}
          disabled={notifications.adding}
        >
          No thanks
        </Button>
        <Button
          variant="brand"
          fullWidth
          onClick={notifications.add}
          disabled={notifications.adding}
        >
          {notifications.adding ? "Adding…" : "Notify me"}
        </Button>
      </div>
    </div>
  );
}

/**
 * The profile page's standing control. Added and muted stay distinct states: a
 * mute can only be undone in the client's own settings, and `addMiniApp()` for
 * an already-added app resolves instantly and changes nothing.
 */
export function MiniAppNotificationSetting() {
  const notifications = useMiniAppNotifications();
  if (!notifications.available || notifications.loading) return null;

  const { added, notificationsEnabled } = notifications.status;

  return (
    <Card title="Notifications">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-text">Farcaster</p>
          <p className="text-xs text-text-muted">
            {notificationsEnabled
              ? "On. We'll tell you when a league settles, when a badge changes, and when someone signs up with your code."
              : added
                ? "You've added League.fun but notifications are off. Turn them back on from this app's settings in your Farcaster client."
                : "Add League.fun to your apps to hear when a league settles or a prize is claimable."}
          </p>
        </div>
        {notificationsEnabled ? (
          <Badge tone="success">On</Badge>
        ) : added ? (
          <Badge tone="warn">Muted</Badge>
        ) : (
          <Button
            variant="brand"
            onClick={notifications.add}
            disabled={notifications.adding}
          >
            {notifications.adding ? "Adding…" : "Turn on"}
          </Button>
        )}
      </div>
      {notifications.outcome === "rejected" && !added ? (
        <p className="mt-3 text-xs text-text-muted">
          Not added. You can tap Turn on again whenever you like.
        </p>
      ) : null}
    </Card>
  );
}
