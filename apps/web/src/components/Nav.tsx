import { buttonClasses, cx, glassSurface } from "@leaguefun/ui";
import type { ReactNode } from "react";
import { NavLink } from "react-router";

/**
 * The navigation model: one list, rendered on two surfaces.
 *
 * The information architecture is Figma's app bar (120:16) plus one pill:
 * Leagues, Leaderboard and Reward Hub pills, then Invite friends, the
 * notifications bell, and the avatar that opens the account
 * dropdown. The Reward Hub pill is a founder decision (docs/DECISIONS.md,
 * 2026-11-23). Home is the logo: `/` for a visitor, `/leagues` for a player
 * (`appHomePath`). There is no Rewards pill —
 * `/rewards` is reached from the wallet and from a `league_completed`
 * notification.
 *
 * Below 640px the same destinations become a bottom tab bar, which the design
 * has no equivalent of. `navItemsFor` is the one rule for who sees what, on
 * both surfaces.
 *
 * There is deliberately no admin entry: admin lives in `apps/admin` on its own
 * subdomain with its own auth (docs/ADMIN_AUTH.md).
 */

export interface NavItem {
  to: string;
  label: string;
  icon: ReactNode;
  /** Exact matching so "/leagues/:id" doesn't light up the Leagues tab twice. */
  end?: boolean;
  /**
   * Also a pill in the desktop header. Invite friends is its own button and
   * Profile is the avatar dropdown. The tab bar renders every item, having
   * neither affordance.
   */
  headerPill?: boolean;
  /** The pill's text, where the header has room for more than the tab's. */
  headerLabel?: string;
  /**
   * Hidden from an anonymous visitor, on both surfaces. A referral link is
   * minted from the signed-in player's own account, so the destination is a
   * dead end without one. The flag lives on the item
   * rather than at either render site, so the rule cannot drift between them.
   *
   * `/profile` is deliberately not flagged: a signed-out tap lands on
   * `/login`, which is a way in, and on a phone it is the only account
   * affordance in the tab bar.
   */
  requiresAuth?: boolean;
}

function Icon({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cx("size-6", className)}
    >
      {children}
    </svg>
  );
}

function InvitePersonIcon({ className }: { className?: string }) {
  return (
    <Icon className={className}>
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M19 8v6M22 11h-6" />
    </Icon>
  );
}

/**
 * The Invite entry, held by reference so the desktop button and the tab bar
 * can be shown to agree about it (see `InviteFriendsButton`).
 */
const INVITE_ITEM: NavItem = {
  // The short label keeps five tabs on one row at 320px; the desktop button
  // spells out "Invite Friends".
  to: "/referral",
  label: "Invite",
  requiresAuth: true,
  icon: <InvitePersonIcon />,
};

export const NAV_ITEMS: readonly NavItem[] = [
  {
    to: "/leagues",
    label: "Leagues",
    headerPill: true,
    icon: (
      <Icon>
        <path d="M6 3h12v4a6 6 0 0 1-12 0V3Z" />
        <path d="M18 5h2a3 3 0 0 1-3 3M6 5H4a3 3 0 0 0 3 3" />
        <path d="M12 13v4M9 21h6M10 17h4" />
      </Icon>
    ),
  },
  {
    to: "/leaderboard",
    label: "Leaderboard",
    headerPill: true,
    icon: (
      <Icon>
        <path d="M4 20h4v-7H4zM10 20h4V6h-4zM16 20h4v-4h-4z" />
      </Icon>
    ),
  },
  INVITE_ITEM,
  {
    // "XP" in the tab bar: five tabs share 320px. The header pill names the
    // page in full.
    to: "/reward-hub",
    label: "XP",
    headerLabel: "Reward Hub",
    headerPill: true,
    icon: (
      <Icon>
        <path d="m12 3 2.6 5.6 6.1.7-4.5 4.2 1.2 6L12 16.5 6.6 19.5l1.2-6-4.5-4.2 6.1-.7L12 3Z" />
      </Icon>
    ),
  },
  {
    to: "/profile",
    label: "Profile",
    icon: (
      <Icon>
        <circle cx="12" cy="8" r="4" />
        <path d="M4 21a8 8 0 0 1 16 0" />
      </Icon>
    ),
  },
];

/** The header's pills, in the tab bar's order. */
export const HEADER_NAV_ITEMS: readonly NavItem[] = NAV_ITEMS.filter(
  (item) => item.headerPill,
);

/**
 * The destinations this visitor may be offered — one rule for both surfaces.
 * Order and item identity are preserved, so `InviteFriendsButton` can ask
 * whether its own entry survived rather than re-testing the flag.
 */
export function navItemsFor(isAuthenticated: boolean): readonly NavItem[] {
  return isAuthenticated
    ? NAV_ITEMS
    : NAV_ITEMS.filter((item) => !item.requiresAuth);
}

/** Header pill nav, desktop only. */
export function HeaderNav() {
  return (
    <nav aria-label="Main" className="hidden gap-1 sm:flex lg:gap-2">
      {HEADER_NAV_ITEMS.map((item) => (
        <NavLink
          key={item.to}
          to={item.to}
          end={item.end}
          className={({ isActive }) =>
            cx(
              "inline-flex min-h-10 items-center whitespace-nowrap rounded-full px-2.5 text-sm transition-all lg:px-4",
              "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
              isActive
                ? "bg-accent font-bold text-text-inverse"
                : "font-medium text-text-secondary hover:text-text",
            )
          }
        >
          {item.headerLabel ?? item.label}
        </NavLink>
      ))}
    </nav>
  );
}

/**
 * "Invite friends" — desktop only, in the right-hand cluster beside the bell,
 * where Figma 120:16 puts it. `buttonClasses` rather than a hand-rolled pill,
 * because the ghost/primary pair is that treatment (invariant 6).
 *
 * The `hidden lg:inline-flex` switch must sit on a wrapper, not on the
 * `NavLink`. `cx` does not dedupe and `buttonClasses()` already emits
 * `inline-flex`, so two display utilities on one element let the generated
 * stylesheet's order pick the winner, which leaves the button on screen below
 * its breakpoint, overlapping the logo.
 *
 * The breakpoint is `lg` (1024px), not the header's usual `sm` (640px):
 * below it the logo, three pills, the bell and the account pill fill the bar.
 *
 * Renders nothing for an anonymous visitor. The question goes to (owner, 2026-09-01).
 * `navItemsFor`, not to `isAuthenticated`, so this button and the tab bar's
 * Invite tab cannot disagree.
 */
export function InviteFriendsButton({
  isAuthenticated,
}: {
  isAuthenticated: boolean;
}) {
  if (!navItemsFor(isAuthenticated).includes(INVITE_ITEM)) return null;

  return (
    <span className="hidden lg:inline-flex">
      <NavLink
        to="/referral"
        className={({ isActive }) =>
          cx(
            buttonClasses({
              variant: isActive ? "primary" : "outline",
              size: "md",
            }),
            "text-sm",
          )
        }
      >
        {/* 14px, the designed icon size on this button. */}
        <InvitePersonIcon className="size-3.5" />
        Invite friends
      </NavLink>
    </span>
  );
}

/**
 * Bottom tab bar — phones only (<640px), where the design has no nav at all.
 *
 * `--lf-tabbar-height` is published in index.css so the page can reserve
 * matching bottom padding and the toaster can sit above it, rather than three
 * files hardcoding the same number.
 *
 * It draws `navItemsFor(isAuthenticated)`: the tab bar is the phone's whole
 * navigation, so an entry hidden from the header must be hidden here too.
 */
export function BottomTabBar({
  isAuthenticated,
}: {
  isAuthenticated: boolean;
}) {
  const items = navItemsFor(isAuthenticated);
  return (
    <nav
      aria-label="Main"
      data-testid="bottom-tab-bar"
      className={cx(
        "fixed inset-x-0 bottom-0 z-40 border-t border-line",
        glassSurface.shell,
        "pb-[var(--lf-safe-bottom)]",
        "sm:hidden",
      )}
    >
      <ul className="flex items-stretch justify-around">
        {items.map((item) => (
          <li key={item.to} className="flex-1">
            <NavLink
              to={item.to}
              end={item.end}
              className={({ isActive }) =>
                cx(
                  // 56px tall: past the 44px minimum, and the whole cell is
                  // the target.
                  "relative flex min-h-14 select-none flex-col items-center justify-center gap-0.5 px-1 py-2 text-xs font-medium",
                  "transition-[color,transform] active:scale-95",
                  "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent",
                  isActive ? "text-accent" : "text-text-muted",
                )
              }
            >
              {({ isActive }) => (
                <>
                  {/* The current tab is marked three ways: the accent, a
                      hairline along the bar's top edge, and a glow on the
                      glyph — so it reads at a glance, not only by colour. */}
                  {isActive ? (
                    <span
                      aria-hidden="true"
                      className="absolute top-0 h-0.5 w-8 animate-(--lf-anim-fade-in) rounded-full bg-accent shadow-glow-hover"
                    />
                  ) : null}
                  <span
                    className={cx(
                      "transition-transform",
                      isActive &&
                        "[filter:drop-shadow(0_0_6px_var(--lf-accent-glow))]",
                    )}
                  >
                    {item.icon}
                  </span>
                  <span className={cx(isActive && "font-semibold")}>
                    {item.label}
                  </span>
                </>
              )}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}
