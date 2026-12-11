import { type NotificationType, notificationTypeLabel } from "@leaguefun/core";
import {
  Badge,
  Button,
  Card,
  SectionHeader,
  Skeleton,
  Switch,
} from "@leaguefun/ui";
import { Link } from "react-router";
import { BellIcon } from "../components/icons";
import { MiniAppNotificationSetting } from "../components/MiniAppNotifications";
import { useWebPush } from "../hooks/useWebPush";
import { pushPromptStore } from "../lib/pushPromptStore";

/**
 * /settings/notifications — the permanent control.
 *
 * The post-join prompt is offered once, because a browser permission request is
 * one-shot per origin. This page is the second way in.
 *
 * "Can this person be notified?" is four separate questions (see `useWebPush`)
 * with four different remedies. Never collapse them: the advice that results
 * cannot work, such as "allow notifications" to someone who must install the
 * app first.
 *
 * The per-type switches show whenever push is available, including on an
 * unsubscribed browser: they are account-level and apply to every device.
 */
export function NotificationSettingsPage() {
  const push = useWebPush();

  return (
    <div className="flex flex-col gap-6">
      <SectionHeader
        icon={<BellIcon />}
        tone="violet"
        title="Notifications"
        subtitle="Choose what League.fun tells you about, and where."
      />

      <DeviceCard push={push} />

      <Card title="What to notify me about">
        <TypeSwitches push={push} />
      </Card>

      {/* Farcaster permission is granted in the player's client, not here.
          Renders nothing on web. */}
      <MiniAppNotificationSetting />

      <p className="text-xs text-text-muted">
        These switches control PUSH only. Every notification still appears in
        your{" "}
        <Link
          to="/leagues"
          // Inline in a sentence: the 44px target is a pseudo-element around
          // the words, not padding that would break the line.
          className="relative underline underline-offset-2 before:absolute before:-inset-x-1 before:-inset-y-4 before:content-[''] hover:text-text-secondary"
        >
          in-app inbox
        </Link>{" "}
        — including prize results, so turning one off can never hide money.
      </p>
    </div>
  );
}

type Push = ReturnType<typeof useWebPush>;

/** Whether this browser can buzz, and when it cannot, the remedy for that case. */
function DeviceCard({ push }: { push: Push }) {
  if (push.loading) {
    return <Skeleton className="h-32" shape="lg" />;
  }

  // Two causes with different remedies: no VAPID key on the deployment, or no
  // Push API in this browser.
  if (!push.available) {
    return (
      <Card title="This device">
        <p className="text-sm text-text-secondary">
          {typeof window !== "undefined" && !("PushManager" in window)
            ? // Almost always iOS Safari, which has the Push API only for an
              // installed home-screen app.
              "This browser can't receive push notifications. On iPhone, add League.fun to your home screen first — Share → Add to Home Screen — then open it from there."
            : "Push notifications aren't available on this deployment yet."}
        </p>
      </Card>
    );
  }

  if (push.blocked) {
    return (
      <Card title="This device" action={<Badge tone="warn">Blocked</Badge>}>
        <p className="text-sm text-text-secondary">
          You've blocked notifications for League.fun. Only your browser
          settings can undo that — look for the lock or bell icon next to the
          address bar, then reload this page.
        </p>
      </Card>
    );
  }

  if (push.subscribed) {
    return (
      <Card title="This device" action={<Badge tone="success">On</Badge>}>
        <div className="flex flex-wrap items-center gap-3">
          <p className="min-w-0 flex-1 text-sm text-text-secondary">
            {push.otherDevices > 0
              ? `Notifications are on here, and on ${push.otherDevices} other ${push.otherDevices === 1 ? "device" : "devices"}.`
              : "Notifications are on for this device."}
          </p>
          <Button
            variant="ghost"
            onClick={() => void push.disable()}
            loading={push.busy}
          >
            {push.busy ? "Turning off…" : "Turn off here"}
          </Button>
        </div>
      </Card>
    );
  }

  return (
    <Card title="This device">
      <div className="flex flex-wrap items-center gap-3">
        <p className="min-w-0 flex-1 text-sm text-text-secondary">
          Get a notification when a league opens, when a round is scored, and
          when a league you're in settles — even with the app closed.
          {push.otherDevices > 0
            ? ` Notifications are already on for ${push.otherDevices} other ${push.otherDevices === 1 ? "device" : "devices"}.`
            : ""}
        </p>
        <Button
          variant="brand"
          onClick={() => {
            // Enabling here answers the post-join prompt either way, so that
            // prompt must not appear on the next join.
            pushPromptStore.markDeclined();
            void push.enable();
          }}
          loading={push.busy}
        >
          {push.busy ? "Enabling…" : "Turn on"}
        </Button>
      </div>
      {push.error ? (
        <p role="alert" className="mt-3 text-xs text-danger">
          {push.error}
        </p>
      ) : null}
    </Card>
  );
}

function TypeSwitches({ push }: { push: Push }) {
  if (push.loading) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        {[0, 1, 2, 3].map((index) => (
          <Skeleton key={index} className="h-14" shape="md" />
        ))}
      </div>
    );
  }

  if (!push.available || push.preferences.length === 0) {
    return (
      <p className="text-sm text-text-muted">
        Per-notification settings appear once push notifications are available.
      </p>
    );
  }

  return (
    <ul className="flex flex-col gap-1">
      {/* The server decides which types exist and their order; the list is
          rendered as received, so a new type needs no frontend release. */}
      {push.preferences.map((preference) => (
        <TypeSwitch
          key={preference.type}
          type={preference.type}
          enabled={preference.pushEnabled}
          // Stays enabled on an unsubscribed browser: account-level setting.
          onChange={(next) => push.setPreference(preference.type, next)}
        />
      ))}
    </ul>
  );
}

function TypeSwitch({
  type,
  enabled,
  onChange,
}: {
  type: NotificationType;
  enabled: boolean;
  onChange: (enabled: boolean) => void;
}) {
  const { title, description } = notificationTypeLabel(type);
  const labelId = `notif-pref-${type}`;

  return (
    <li className="flex items-center gap-3 rounded-md px-1 py-2">
      <span className="min-w-0 flex-1">
        <span id={labelId} className="block text-sm font-semibold text-text">
          {title}
        </span>
        {description ? (
          <span className="mt-0.5 block text-xs text-text-muted">
            {description}
          </span>
        ) : null}
      </span>
      <Switch checked={enabled} onChange={onChange} labelledBy={labelId} />
    </li>
  );
}
