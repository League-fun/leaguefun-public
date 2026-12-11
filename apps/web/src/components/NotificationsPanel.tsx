import {
  type BadgeTier,
  describeNotification,
  markNotificationReadMutation,
  type Notification,
  notificationIcon,
  notificationsQuery,
  notificationTarget,
  splitNotifications,
  unreadNotificationCount,
} from "@leaguefun/core";
import {
  Avatar,
  Button,
  buttonClasses,
  cx,
  glassSurface,
  RankGem,
  Sheet,
  Spinner,
} from "@leaguefun/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { dismissedNotificationsStore } from "../lib/dismissedNotificationsStore";

/**
 * The in-app notification inbox. Rides the Sheet primitive's `right`
 * placement: a bottom sheet on a phone, a full-height right rail at >=768px.
 *
 * Every decision — words, routes, icons, unread math — lives in
 * `@leaguefun/core`'s notifications.ts; this renders and dispatches. The list
 * is TanStack Query state; mark-read is the optimistic mutation from core.
 *
 * Separate from the Farcaster mini-app notification hooks
 * (useMiniAppNotifications), which manage push permission inside a Farcaster
 * host. This is the inbox the API serves to every surface.
 */

/** One query, both numbers: the full list, with unread derived from it. */
function useNotifications(enabled: boolean) {
  return useQuery(
    notificationsQuery(apiClient, { includeRead: true, enabled }),
  );
}

/**
 * The bell in the header. Renders nothing when signed out — the API 401s.
 *
 * Owns `dismissedIds`, not `NotificationsPanel`: the bell's count and the
 * panel's list must read one query cache entry through one filter. Two copies
 * let the bell keep counting a row nothing on screen can reach again —
 * `markAllRead` only ever iterates the visible rows — whenever the two
 * diverge, such as a rolled-back optimistic patch or two mark-read mutations
 * racing on the shared cache entry.
 */
export function NotificationsButton() {
  const { isAuthenticated, did } = useAuth();
  const [open, setOpen] = useState(false);
  const list = useNotifications(isAuthenticated);
  // Removed-locally ids, latched per account in localStorage so a reopen or a
  // reload keeps a dismissed row gone. Re-read whenever `did` changes, never
  // assumed stable: during session restore this mounts with
  // `isAuthenticated: true` and `did: null`, and without the re-read every id
  // dismissed under the resolved DID stays invisible for this mount's life.
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  useEffect(() => {
    setDismissedIds(did ? dismissedNotificationsStore.list(did) : new Set());
  }, [did]);

  const dismiss = (id: string) => {
    setDismissedIds((prev) => new Set(prev).add(id));
    if (did) dismissedNotificationsStore.dismiss(did, id);
  };
  const restore = (id: string) => {
    setDismissedIds((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    if (did) dismissedNotificationsStore.restore(did, id);
  };

  const notifications = (list.data ?? []).filter(
    (notification) => !dismissedIds.has(notification.id),
  );
  const unread = unreadNotificationCount(notifications);

  if (!isAuthenticated) return null;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={
          unread > 0 ? `Notifications, ${unread} unread` : "Notifications"
        }
        className={cx(
          "relative inline-flex size-11 items-center justify-center rounded-full text-text-secondary transition-colors hover:bg-surface-bright hover:text-text",
          "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
        )}
      >
        <BellGlyph />
        {unread > 0 ? (
          <UnreadCountBadge
            count={unread}
            testId="notifications-unread-badge"
            className="absolute right-1 top-1 h-4 min-w-4 px-1 text-[10px]"
          />
        ) : null}
      </button>

      <NotificationsPanel
        open={open}
        onClose={() => setOpen(false)}
        list={list}
        notifications={notifications}
        onDismiss={dismiss}
        onRestore={restore}
      />
    </>
  );
}

function NotificationsPanel({
  open,
  onClose,
  list,
  notifications,
  onDismiss,
  onRestore,
}: {
  open: boolean;
  onClose: () => void;
  /** The parent's query — same query key, so this is a second observer of one
   * cache entry, never a second fetch. */
  list: ReturnType<typeof useNotifications>;
  /** Already filtered against `dismissedIds` — the one filtered view the
   * bell's count is also built from. */
  notifications: Notification[];
  onDismiss: (id: string) => void;
  onRestore: (id: string) => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const markRead = useMutation(
    markNotificationReadMutation(apiClient, queryClient),
  );

  // The undo affordance for the last removal. Cleared on close so reopening
  // never shows a stale banner, and it expires on its own — nothing breaks if
  // a player misses it.
  const [lastRemoved, setLastRemoved] = useState<{
    id: string;
    title: string;
  } | null>(null);
  const undoRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!lastRemoved) return;
    undoRef.current?.focus();
    const timer = window.setTimeout(() => setLastRemoved(null), 6000);
    return () => window.clearTimeout(timer);
  }, [lastRemoved]);

  const { unread, read } = splitNotifications(notifications);

  const openTarget = (notification: Notification) => {
    if (notification.read_at === null) markRead.mutate(notification.id);
    closePanel();
    void navigate(notificationTarget(notification));
  };

  const markAllRead = () => {
    // One optimistic mutation per row; the server endpoint is per-id and
    // idempotent, so a partial failure leaves the rest marked.
    for (const notification of unread) markRead.mutate(notification.id);
  };

  const closePanel = () => {
    setLastRemoved(null);
    onClose();
  };

  /** Hides a row through the shared `dismissedIds` the bell's count also
   * reads. Split out from `removeNotification` because it must never run
   * before the server has recorded the row as read — see there. */
  const hideLocally = (notification: Notification) => {
    onDismiss(notification.id);
    setLastRemoved({
      id: notification.id,
      title: describeNotification(notification).title,
    });
  };

  /**
   * There is no delete endpoint, so a removal hides the row client-side and
   * marks it read, keeping the unread badge and the section split in step with
   * what is on screen.
   *
   * The hide latches only from the mutation's `onSuccess`.
   * `markNotificationReadMutation` rolls its optimistic patch back on error,
   * so an unconditional latch could hide a row the server never marked read.
   * A row that is already read has nothing to wait on.
   */
  const removeNotification = (notification: Notification) => {
    if (notification.read_at === null) {
      markRead.mutate(notification.id, {
        onSuccess: () => hideLocally(notification),
      });
    } else {
      hideLocally(notification);
    }
  };

  const undoRemoval = () => {
    if (!lastRemoved) return;
    onRestore(lastRemoved.id);
    setLastRemoved(null);
  };

  return (
    <Sheet
      open={open}
      onClose={closePanel}
      placement="right"
      // Figma 905:1486 puts the unread count in a red pill beside the header
      // word, so it goes in the `title` slot rather than Sheet's separate
      // `description` line. The pill is `aria-hidden` — bare digits would read
      // as part of the dialog's accessible name ("Notifications 3", no unit) —
      // and an `sr-only` span carries the words.
      title={
        <span className="inline-flex items-center gap-2">
          Notifications
          {unread.length > 0 ? (
            <>
              <UnreadCountBadge
                count={unread.length}
                testId="notifications-panel-unread-count"
                className="h-5 min-w-5 px-1.5 text-xs"
              />
              <span className="sr-only">{unread.length} unread</span>
            </>
          ) : null}
        </span>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-center gap-2">
          {unread.length > 0 ? (
            <Button variant="ghost" fullWidth onClick={markAllRead}>
              Mark all as read
            </Button>
          ) : null}
          {/* The inbox is where a player notices they get too much or too
              little, so the switch belongs one tap away. */}
          <Link
            to="/settings/notifications"
            onClick={closePanel}
            className={cx(
              buttonClasses({ variant: "ghost" }),
              unread.length > 0 ? undefined : "w-full",
            )}
          >
            Settings
          </Link>
        </div>

        {list.isPending ? (
          <div className="flex justify-center py-16" aria-busy="true">
            <Spinner />
          </div>
        ) : list.isError ? (
          <div role="alert" className="rounded-md bg-danger-soft p-3">
            <p className="text-sm text-text-secondary">
              Couldn't load notifications: {list.error.message}
            </p>
            <div className="mt-2">
              <Button variant="ghost" onClick={() => void list.refetch()}>
                Retry
              </Button>
            </div>
          </div>
        ) : notifications.length === 0 ? (
          <EmptyInbox allDismissed={(list.data ?? []).length > 0} />
        ) : (
          <>
            {unread.length > 0 ? (
              // Figma 905:1486's own words for the two sections.
              <NotificationSection
                heading="To view"
                notifications={unread}
                onOpen={openTarget}
                onMarkRead={(id) => markRead.mutate(id)}
                onRemove={removeNotification}
              />
            ) : null}
            {read.length > 0 ? (
              <NotificationSection
                heading="Past"
                notifications={read}
                onOpen={openTarget}
                onRemove={removeNotification}
                muted
              />
            ) : null}
          </>
        )}

        {/* Removing a row also removes its own button from the DOM, so this
            live region is the only thing a screen-reader user hears about it.
            It doubles as the undo affordance, because the removal is durable. */}
        <div aria-live="polite" role="status">
          {lastRemoved ? (
            <div className="flex items-center justify-between gap-3 rounded-md border border-line bg-surface-bright px-4 py-3 text-sm text-text-secondary">
              <span>Removed "{lastRemoved.title}"</span>
              <button
                ref={undoRef}
                type="button"
                onClick={undoRemoval}
                className="shrink-0 rounded-sm font-semibold text-accent hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                Undo
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </Sheet>
  );
}

/**
 * `allDismissed` separates "nothing has ever landed here" from "you removed
 * everything that had" — the API's list is non-empty but every row is locally
 * hidden. The same words for both would be a lie in the second case.
 */
function EmptyInbox({ allDismissed }: { allDismissed: boolean }) {
  return (
    <div className="flex flex-col items-center gap-3 py-16 text-center">
      <span className="text-text-muted">
        <BellGlyph size={40} />
      </span>
      <p className="text-sm text-text-secondary">
        {allDismissed ? "Nothing left to see" : "No notifications yet"}
      </p>
      <p className="text-xs text-text-muted">
        {allDismissed
          ? "You removed everything in your inbox. Anything new still lands here."
          : "New leagues, match results, prizes and badge changes land here."}
      </p>
    </div>
  );
}

function NotificationSection({
  heading,
  notifications,
  onOpen,
  onMarkRead,
  onRemove,
  muted = false,
}: {
  heading: string;
  notifications: Notification[];
  onOpen: (notification: Notification) => void;
  /** Present only for the unread section — read rows have nothing to mark. */
  onMarkRead?: (id: string) => void;
  onRemove: (notification: Notification) => void;
  muted?: boolean;
}) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-text-muted">
        {heading}
      </h3>
      <ul className="flex flex-col gap-2">
        {notifications.map((notification) => (
          <NotificationCard
            key={notification.id}
            notification={notification}
            onOpen={() => onOpen(notification)}
            onMarkRead={
              onMarkRead ? () => onMarkRead(notification.id) : undefined
            }
            onRemove={() => onRemove(notification)}
            muted={muted}
          />
        ))}
      </ul>
    </section>
  );
}

function NotificationCard({
  notification,
  onOpen,
  onMarkRead,
  onRemove,
  muted,
}: {
  notification: Notification;
  onOpen: () => void;
  onMarkRead?: () => void;
  onRemove: () => void;
  muted: boolean;
}) {
  const { title, message } = describeNotification(notification);
  return (
    <li
      // Figma 905:1486 draws a glass row, and only in its unread state — the
      // read/unread border strength is ours.
      className={cx(
        "flex items-start gap-3 rounded-lg border p-5",
        glassSurface.cardDeep,
        muted ? "border-line opacity-70" : "border-line-strong",
      )}
    >
      {/* The body is the navigation target; mark-read is its own button so
          the two taps can't be confused on a phone. */}
      <button
        type="button"
        onClick={onOpen}
        className={cx(
          "flex min-h-11 min-w-0 flex-1 cursor-pointer items-start gap-3 text-left",
          "rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
        )}
      >
        <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center text-text-secondary">
          <NotificationGlyph notification={notification} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-text">{title}</span>
          {message ? (
            <span className="mt-0.5 block text-xs text-text-muted">
              {message}
            </span>
          ) : null}
        </span>
      </button>
      {onMarkRead ? (
        <button
          type="button"
          onClick={onMarkRead}
          aria-label={`Mark as read: ${title}`}
          className={cx(
            "inline-flex size-11 shrink-0 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-surface-bright hover:text-text",
            "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
          )}
        >
          <CheckGlyph />
        </button>
      ) : null}
      {/* Hides the row and marks it read; there is no backend delete. */}
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove: ${title}`}
        className={cx(
          "inline-flex size-11 shrink-0 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-surface-bright hover:text-danger",
          "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
        )}
      >
        <TrashGlyph />
      </button>
    </li>
  );
}

function NotificationGlyph({ notification }: { notification: Notification }) {
  const icon = notificationIcon(notification);
  switch (icon.kind) {
    case "trophy":
      return <TrophyGlyph />;
    case "new-league":
      return (
        <span className="text-accent">
          <SparkGlyph />
        </span>
      );
    case "streak-at-risk":
      // Warn, not danger: the streak is still savable at this point.
      return (
        <span className="text-warn">
          <HourglassGlyph />
        </span>
      );
    case "match":
      // The same success/danger pair the league page's match rows use.
      return (
        <span className={icon.won ? "text-success" : "text-danger"}>
          <MatchGlyph won={icon.won} />
        </span>
      );
    case "referral":
      return <Avatar size="sm" username={icon.username ?? undefined} />;
    case "badge":
      return <BadgeGlyph tier={icon.tier} />;
    case "streak-lost":
      return (
        <span className="text-danger">
          <TrendDownGlyph />
        </span>
      );
    default:
      return <BellGlyph />;
  }
}

function BadgeGlyph({ tier }: { tier: BadgeTier | null }) {
  // A bare gem, not the full `Badge` pill: the pill's padding and label
  // overflow the 36px icon slot, and the message already names the tier.
  if (tier === null) return <BellGlyph />;
  return <RankGem tier={tier} />;
}

/**
 * The unread-count pill, shared by the bell and the panel header, so the "9+"
 * clamp lives in one place. Always `aria-hidden`: bare digits make a poor
 * accessible name, so the caller supplies real words alongside it.
 */
function UnreadCountBadge({
  count,
  testId,
  className,
}: {
  count: number;
  testId?: string;
  className?: string;
}) {
  return (
    <span
      data-testid={testId}
      aria-hidden="true"
      className={cx(
        "inline-flex items-center justify-center rounded-full bg-danger font-bold leading-none text-text",
        className,
      )}
    >
      {count > 9 ? "9+" : count}
    </span>
  );
}

function BellGlyph({ size = 22 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.73 21a2 2 0 0 1-3.46 0" />
    </svg>
  );
}

function TrophyGlyph() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={22}
      height={22}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6 3h12v4a6 6 0 0 1-12 0V3Z" />
      <path d="M18 5h2a3 3 0 0 1-3 3M6 5H4a3 3 0 0 0 3 3" />
      <path d="M12 13v4M9 21h6M10 17h4" />
    </svg>
  );
}

function HourglassGlyph() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={22}
      height={22}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6 3h12M6 21h12" />
      <path d="M8 3v3.5a4 4 0 0 0 1.6 3.2L12 12l-2.4 2.3A4 4 0 0 0 8 17.5V21" />
      <path d="M16 3v3.5a4 4 0 0 1-1.6 3.2L12 12l2.4 2.3a4 4 0 0 1 1.6 3.2V21" />
    </svg>
  );
}

function SparkGlyph() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={22}
      height={22}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 3v4M12 17v4M3 12h4M17 12h4" />
      <path d="M12 8.5 13.4 11l2.6 1-2.6 1-1.4 2.5L10.6 13 8 12l2.6-1L12 8.5Z" />
    </svg>
  );
}

function MatchGlyph({ won }: { won: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={22}
      height={22}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {won ? (
        <>
          <path d="m6 14 6-6 6 6" />
          <path d="M12 8v12" />
        </>
      ) : (
        <>
          <path d="m6 10 6 6 6-6" />
          <path d="M12 16V4" />
        </>
      )}
    </svg>
  );
}

function TrendDownGlyph() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={22}
      height={22}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m3 7 6 6 4-4 8 8" />
      <path d="M21 11v6h-6" />
    </svg>
  );
}

function CheckGlyph() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={20}
      height={20}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function TrashGlyph() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={20}
      height={20}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 7h16M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2m3 0-.87 12.14A2 2 0 0 1 15.14 21H8.86a2 2 0 0 1-1.99-1.86L6 7" />
      <path d="M10 11v6M14 11v6" />
    </svg>
  );
}
