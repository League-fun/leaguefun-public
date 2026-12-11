import { accountMenuIdentity, appHomePath, selfQuery } from "@leaguefun/core";
import { Avatar, cx, glassSurface } from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { Suspense } from "react";
import { Link, Outlet, useLocation } from "react-router";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { resolvePlayerMascotUrl } from "../lib/playerMascot";
import { AccountMenu } from "./AccountMenu";
import { MiniAppNotice } from "./MiniAppNotice";
import { BottomTabBar, HeaderNav, InviteFriendsButton } from "./Nav";
import { NotificationsButton } from "./NotificationsPanel";
import { SignInCta } from "./SignInCta";
import { Wordmark } from "./Wordmark";

/**
 * The app shell.
 *
 * The header reserves `--lf-header-h` at the top (index.css). From `sm` the
 * bar floats inside that space, a raised panel with a hairline on every
 * side (`glassSurface.modal`). Below `sm` it is attached to the top edge.
 *
 * The menu is Figma 120:16 plus the Reward Hub pill: Leagues, Leaderboard and
 * Reward Hub as pills on the left, then the "Invite Friends" button, the
 * notifications bell, and the green account pill that opens the dropdown.
 * There is no "Rewards" pill — /rewards is reached from the wallet and from
 * the completed-league notification. Signed out, the right-hand cluster is
 * just "Sign in" (owner, 2026-09-01), because the other three all belong to an
 * account — a referral link is minted from the signed-in player's own account,
 * so offering it to an anonymous visitor is a dead end.
 *
 * The frame draws no logo. The logo stays here because it is how home is
 * reached. For a visitor it goes to `/`, the marketing page, and it is the
 * only link to it anywhere in the app. For a player it goes to `/leagues`.
 * The pitch is for a product they already use (docs/DECISIONS.md,
 * 2026-12-09).
 *
 * Below 640px the header keeps the logo, the bell and the account control, and
 * a bottom tab bar carries navigation. Checked at 320px: nothing scrolls
 * horizontally (`min-w-0` on the content column enforces it), content clears
 * both fixed bars, and every affordance is tappable without hover.
 *
 * The marketing home is deliberately not under this shell — see `AppRoutes`.
 */
export function Layout() {
  const {
    isAuthenticated,
    did,
    email,
    walletAddress,
    solanaWalletAddress,
    hostWallet,
    solanaWalletSetup,
    evmWalletSetup,
  } = useAuth();
  const { pathname } = useLocation();
  // Powers the header avatar's mascot; falls back to the generated initial
  // circle until it resolves, or if the request never does.
  const profile = useQuery(selfQuery(apiClient, isAuthenticated));
  // The head of the account dropdown. Core decides which name wins
  // and how the address is shortened; this supplies the inputs.
  const identity = accountMenuIdentity({
    user: profile.data,
    did,
    email,
    walletAddress,
    solanaWalletAddress,
    hostWallet,
    evmWalletSetup,
    solanaWalletSetup,
  });

  return (
    // The shell paints no ground: the body's --lf-bg shows through.
    <div className="min-h-dvh text-text">
      {/* The ambient light is what a pane's backdrop filter has to show. It
          is a fixed layer, not a fixed background attachment: that moves
          every scroll in Chrome to the main thread, and the Seeker then
          dropped 60% of the frames (docs/DECISIONS.md, 2026-12-09).
          -z-10 paints it over the body's ground and under all content. */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 -z-10 bg-ambient"
      />
      {/* The bar floats from `sm`: the header keeps the reserved height
          (--lf-header-h) and the bar sits inside it, clear of the top edge.
          The header itself takes no clicks, so the page stays pressable in
          the gap around the bar. */}
      <header className="pointer-events-none fixed inset-x-0 top-0 z-40 mx-auto h-[calc(var(--lf-header-h)+var(--lf-safe-top))] w-full max-w-[1288px] sm:px-4 sm:pt-4 md:px-6">
        <div
          className={cx(
            "pointer-events-auto flex h-full w-full items-center justify-between",
            "rounded-b-lg border-b border-line sm:rounded-xl sm:border",
            glassSurface.modal,
            "px-4 sm:px-3 md:px-4 lg:px-5",
            // The notch sits above the bar on iOS; without this the logo
            // hides under it in a standalone install.
            "pt-(--lf-safe-top) sm:pt-0",
          )}
        >
          <div className="flex min-w-0 items-center gap-3 sm:gap-2 md:gap-3 lg:gap-6">
            <Wordmark to={appHomePath({ isAuthenticated })} />
            <HeaderNav />
          </div>

          <div className="flex shrink-0 items-center gap-2 sm:gap-2.5">
            {/* Invite Friends is desktop-only and signed-in only. It turns on
              at `lg`, not `sm`; see InviteFriendsButton in Nav.tsx for the
              overlap that forced the wider breakpoint. */}
            <InviteFriendsButton isAuthenticated={isAuthenticated} />
            {/* The in-app inbox; renders nothing signed out. */}
            <NotificationsButton />
            {isAuthenticated ? (
              <>
                {/* Below 640px, a bare link to /profile: the tab bar already
                  carries a Profile destination, so a popover would be a
                  second way to the same place. */}
                <Link
                  to="/profile"
                  aria-label="Your profile"
                  className="flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-full px-1 transition-transform active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent sm:hidden"
                >
                  <Avatar
                    size="sm"
                    pfpIndex={profile.data?.pfp_index}
                    imageUrl={resolvePlayerMascotUrl(profile.data?.pfp_index)}
                    username={profile.data?.username ?? did ?? undefined}
                  />
                </Link>

                {/* At >=640px, the green pill — avatar and chevron, nothing else
                  — opening the account card: name, email, address, "My
                  profile", "Log out". The wallet address belongs in the card,
                  not out in the app bar. */}
                <AccountMenu
                  className="hidden sm:flex"
                  identity={identity}
                  label={profile.data ? identity.name : undefined}
                >
                  <Avatar
                    size="sm"
                    pfpIndex={profile.data?.pfp_index}
                    imageUrl={resolvePlayerMascotUrl(profile.data?.pfp_index)}
                    username={profile.data?.username ?? did ?? undefined}
                  />
                </AccountMenu>
              </>
            ) : (
              // `md`, not `sm`: this is the way into the app from a
              // signed-out /leagues, so it is the sole thing to press —
              // which is the case packages/ui reserves `sm` against. The
              // landing header's Sign in is `md` for the same reason.
              <SignInCta variant="ghost" size="md">
                Sign in
              </SignInCta>
            )}
          </div>
        </div>
      </header>

      {/*
        Content container, capped at 1240px and offset by the fixed header
        (--lf-header-h). min-w-0 stops a wide child — a long league name, a
        table — from stretching the column and scrolling the body sideways at
        320px.
      */}
      <main
        className={cx(
          "mx-auto min-w-0 max-w-[1240px] px-3 sm:px-4 md:px-6",
          "pt-[calc(var(--lf-header-h)+var(--lf-safe-top)+0.75rem)] sm:pt-[calc(var(--lf-header-h)+var(--lf-safe-top)+1rem)] md:pt-[calc(var(--lf-header-h)+var(--lf-safe-top)+1.25rem)]",
          "pb-[calc(var(--lf-tabbar-height)+var(--lf-safe-bottom)+0.75rem)] sm:pb-4 md:pb-5",
        )}
      >
        {/*
          The suspense boundary for the code-split pages (see AppRoutes) sits
          inside the shell, so a cold deep link paints the header and the tab
          bar immediately and only the content column waits for its chunk.
          `fallback={null}` is deliberate: every page draws its own skeletons
          on mount, and a generic skeleton here would render for a frame and
          then be replaced — the exact layout shift skeletons exist to prevent.
          An empty column shifts nothing, because the header is fixed and the
          tab bar is anchored to the viewport bottom. In-app navigations never
          show this fallback: React Router navigates inside `startTransition`,
          which keeps the previous page on screen until the chunk lands.
        */}
        <Suspense fallback={null}>
          {/*
            A new screen fades in. Keyed on the pathname this shell renders
            against — `useLocation` inside `<Routes location>` reports the
            BACKGROUND location while the desktop draft overlay is open, so
            the grid underneath does not re-run the fade when the overlay
            opens or closes. Opacity only: a transform here would make this
            box the containing block for the draft screen's `fixed` join bar.
          */}
          <div key={pathname} className="animate-(--lf-anim-fade-in)">
            <Outlet />
          </div>
        </Suspense>
      </main>

      <BottomTabBar isAuthenticated={isAuthenticated} />
      <MiniAppNotice walletAddress={walletAddress} />
    </div>
  );
}
