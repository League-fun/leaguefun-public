import { Overlay } from "@leaguefun/ui";
import { Suspense, useCallback } from "react";
import {
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router";
import { ChainScopeKeeper } from "./components/ChainScopeKeeper";
import { Layout } from "./components/Layout";
import { PageTitle } from "./components/PageTitle";
import { RequireAuth } from "./components/RequireAuth";
import { ScrollToTop } from "./components/ScrollToTop";
import { useOverlayBackground } from "./hooks/useLeagueOverlay";
import { closeThroughDraftGuard } from "./lib/draftExitGuard";
import { lazyPage } from "./lib/lazyPage";
import {
  OVERLAY_LABEL,
  type OverlayBackground,
} from "./lib/overlayPresentation";
import { HomePage, HomeRoute } from "./pages/HomePage";
import { JoinPage } from "./pages/JoinPage";
import { LeaguesPage } from "./pages/LeaguesPage";
import { LoginPage } from "./pages/LoginPage";

/*
 * ## Which pages are static, and why the rest are not
 *
 * `HomePage` and `LeaguesPage`: `/` is the marketing front door and `/leagues`
 * is the dashboard, the PWA's `start_url` and the wildcard redirect target, so
 * one of the two is the first screen of every session.
 *
 * `JoinPage` and `LoginPage`: `/join?ref=CODE` is how every referral and every
 * invite arrives, and it is a cold first visit by definition. Lazy, that URL
 * pays TWO chunk fetches in series before a sign-in screen can mount — the join
 * shell, then the login screen it redirects to. JoinPage is 318 bytes; together
 * the two add 1.3KB gz to first paint (275 + 1,079 bytes as separate chunks),
 * against two serial round trips on the path every referral arrives by.
 *
 * Every other page is behind `lazyPage()`. THE BUDGET, before you move a page
 * across this boundary — apps/web/CLAUDE.md sends you here for it:
 *
 *   Splitting one or two thin pages makes first paint BIGGER. Lazying Invite +
 *   Referral alone cost ~3KB gz of lost cross-chunk tree-shaking to move ~2KB
 *   of page code.
 *
 *   Splitting the whole set wins, because code shared between lazy pages is
 *   emitted once and the overhead amortises: all twelve non-dashboard pages
 *   moved 150KB raw / 33.5KB gz — 12% of first-paint JS, 938KB down to 789KB
 *   raw.
 *
 * Scope is what decides it, so a single page moved on its own is the losing
 * case measured above.
 *
 * This does not move viem off first paint. The dashboard itself retains that
 * closure — the card's join flow and the create sheet reach `lib/chain.ts` and
 * core's calldata encoders — so it ships with the entry however the other
 * routes load.
 *
 * The mechanics:
 *
 *   - `.then((m) => ({ default: m.X }))` adapts our named page exports to
 *     the default export `lazy()` insists on.
 *   - `lazyPage` rather than `lazy` directly. A chunk fetched on a navigation
 *     can be gone from the server on a tab that was open during a deploy, and
 *     a rejected dynamic import is a render-time throw that takes down the
 *     WHOLE app at `AppErrorBoundary`. `lib/staleBuild.ts` has the failure and
 *     why `location.reload()` alone does not fix it.
 *   - Suspense boundaries live INSIDE the shell (`Layout`, around its outlet)
 *     and inside the overlay below, so a cold deep link to a lazy route paints
 *     the header and tab bar while its chunk loads. React Router navigates
 *     inside `startTransition`, so an in-app navigation shows no fallback.
 *   - The PWA still precaches every page chunk (see `vite/precache.ts`): a
 *     lazy page left the first-paint waterfall, not the installed app shell.
 *   - `AppRoutes.lazy.test.ts` pins the boundary in both directions, because
 *     nothing else fails when a page quietly goes static again.
 */
const DraftPage = lazyPage(() =>
  import("./pages/DraftPage").then((m) => ({ default: m.DraftPage })),
);
const LeaderboardPage = lazyPage(() =>
  import("./pages/LeaderboardPage").then((m) => ({
    default: m.LeaderboardPage,
  })),
);
const LeagueDetailPage = lazyPage(() =>
  import("./pages/LeagueDetailPage").then((m) => ({
    default: m.LeagueDetailPage,
  })),
);
const NotificationSettingsPage = lazyPage(() =>
  import("./pages/NotificationSettingsPage").then((m) => ({
    default: m.NotificationSettingsPage,
  })),
);
const RedeemPage = lazyPage(() =>
  import("./pages/RedeemPage").then((m) => ({ default: m.RedeemPage })),
);
const ProfilePage = lazyPage(() =>
  import("./pages/ProfilePage").then((m) => ({ default: m.ProfilePage })),
);
const ReferralPage = lazyPage(() =>
  import("./pages/ReferralPage").then((m) => ({ default: m.ReferralPage })),
);
const RewardHubPage = lazyPage(() =>
  import("./pages/RewardHubPage").then((m) => ({ default: m.RewardHubPage })),
);
const RewardsPage = lazyPage(() =>
  import("./pages/RewardsPage").then((m) => ({ default: m.RewardsPage })),
);
const TutorialPage = lazyPage(() =>
  import("./pages/TutorialPage").then((m) => ({ default: m.TutorialPage })),
);
const WalletPage = lazyPage(() =>
  import("./pages/WalletPage").then((m) => ({ default: m.WalletPage })),
);

/**
 * `/` is the marketing homepage, for everybody — what league.fun serves at `/`
 * in production, and where the app header's logo takes a visitor. A signed-in
 * player's logo goes to /leagues (core `appHomePath`), so redirecting them at
 * `/` too would leave them no way to see the homepage. `/home` is an alias so links in the wild still resolve.
 *
 * The one redirect that stays is the Farcaster one: a host opens the manifest's
 * homeUrl, which IS `/`. That is a host-context decision, not an auth one.
 *
 * `/` and `/home` sit OUTSIDE the `<Layout>` route. The page brings its own
 * shell (`components/LandingHeader`, Figma 139:182) so its hero art runs the
 * full viewport width, instead of being squeezed into the app's 1240px content
 * column under the app's nav.
 *
 * There is NO /admin route, and there never will be. Admin is a separate app
 * (`apps/admin`) on its own subdomain with its own session auth — see
 * docs/ADMIN_AUTH.md. A route that does not exist cannot be reached by guessing
 * a URL.
 *
 * ## Two presentations, one route table
 *
 * On a wide viewport, the DRAFT screen opened FROM the grid draws over the grid
 * instead of replacing it. `/leagues/:id` deliberately does NOT overlay: league (owner, 2026-09-01).
 * detail is a full page under the app header, with "← Back to your Leagues" for
 * the way out and no close affordance (see `lib/overlayPresentation`).
 *
 * It is a presentation, not a state: the URL is the same canonical
 * `/leagues/:id/draft`, and a share, a bookmark, a reload or a phone renders
 * the identical page. So the table below is rendered TWICE — once against the
 * background location (the grid, still mounted, still holding its filter tab)
 * and once against the real one, inside the dialog. The page components are the
 * same components; only the box around them differs.
 *
 * `lib/overlayPresentation` owns every rule about which is which.
 */
export function AppRoutes() {
  const location = useLocation();
  const background = useOverlayBackground();
  // The location the route table below actually renders against — see
  // `ScrollToTop`'s own doc comment for why this is not always the raw router
  // location.
  const routedPathname = background ? background.pathname : location.pathname;

  return (
    <>
      {/*
        The browser tab's title, from the same route→meta table the link-preview
        cards come out of (`edge/pageMeta.ts`).
      */}
      <PageTitle />
      <ChainScopeKeeper />
      <ScrollToTop
        pathname={routedPathname}
        hash={background ? "" : location.hash}
      />
      {/*
        With an overlay this matches the grid instead of the real location, so
        the grid keeps rendering — and keeps its React state, its filter tab and
        its scroll — underneath the dialog.

        The `location` prop is passed ALWAYS, never conditionally. React Router
        wraps the matched tree in a `LocationContext.Provider` only when it is
        given one, so a prop that appears and disappears changes the element
        type here and remounts the entire app under it: the grid would reload
        every time a league opened, which is the navigation this avoids.
      */}
      <Routes
        location={
          background
            ? { pathname: background.pathname, search: background.search }
            : location
        }
      >
        {/* Outside <Layout> on purpose — the marketing page is its own
            shell; see the header comment. */}
        <Route path="/" element={<HomeRoute />} />
        <Route path="home" element={<HomePage />} />
        {/* The maintenance page's return link and refresh land here, a path
            the service worker sends to the network, so the edge can redirect
            it while maintenance is on (core `maintenance.ts`). Once it is off,
            the request reaches the app, and this sends it home. */}
        <Route path="maintenance" element={<Navigate to="/" replace />} />

        <Route element={<Layout />}>
          <Route path="leagues" element={<LeaguesPage />} />
          <Route path="leagues/:id" element={<LeagueDetailPage />} />
          {/* Public on purpose: browsing the coin pool and trying a lineup
            should not require an account. The CTA turns into "Sign in to
            join", so the wall is at the money, not at the door. */}
          <Route path="leagues/:id/draft" element={<DraftPage />} />
          <Route path="leaderboard" element={<LeaderboardPage />} />
          {/* Referral-link landing. /join must capture ?ref= into storage
            BEFORE any OAuth redirect can wipe the URL — that code is what
            attributes the signup. */}
          <Route path="join" element={<JoinPage />} />
          {/* Public like /rewards: signed out it pitches and prompts
            sign-in; the PRO gate on the personal data lives in the page,
            mirroring the API's own gating. */}
          <Route path="referral" element={<ReferralPage />} />
          <Route path="rewards" element={<RewardsPage />} />
          {/* Public like /referral: signed out it pitches and prompts
            sign-in. The xp_awarded notification opens it. */}
          <Route path="reward-hub" element={<RewardHubPage />} />
          <Route
            path="profile"
            element={
              <RequireAuth>
                <ProfilePage />
              </RequireAuth>
            }
          />
          {/* Guarded like /profile: everything on it is the signed-in
              user's own money. There is no nav entry, and exactly one door:
              the profile's balance card. Deposit and withdraw open their
              dialog where the player already is, so a flow never comes here
              (docs/DECISIONS.md, 2026-09-08); what is left is the full
              address, the chain's ledger and lifetime winnings. */}
          <Route
            path="wallet"
            element={
              <RequireAuth>
                <WalletPage />
              </RequireAuth>
            }
          />
          {/* Guarded like /profile: a push subscription belongs to an
              account. Signed out there is nothing to configure. */}
          <Route
            path="settings/notifications"
            element={
              <RequireAuth>
                <NotificationSettingsPage />
              </RequireAuth>
            }
          />
          {/* A contest link: /redeem?code=PRO-…. Guarded, because a code
              belongs to the account that redeems it. */}
          <Route
            path="redeem"
            element={
              <RequireAuth>
                <RedeemPage />
              </RequireAuth>
            }
          />
          <Route path="login" element={<LoginPage />} />
          {/* Both aliases — links in the wild use each. */}
          <Route path="tutorial" element={<TutorialPage />} />
          <Route path="how-to-play" element={<TutorialPage />} />
          {/* Unknown paths land on the dashboard rather than a blank
            screen — including anything anyone tries under /admin. */}
          <Route path="*" element={<Navigate to="/leagues" replace />} />
        </Route>
      </Routes>

      {background ? <LeagueOverlay background={background} /> : null}
    </>
  );
}

/**
 * The draft screen, drawn over the grid.
 *
 * A second reference to the SAME component, not a second copy: `DraftPage`
 * knows nothing about being in a dialog, which is what keeps the two
 * presentations identical. This `<Routes>` is a SIBLING of the table above, so
 * it matches the router's own location while that table matches the
 * background's.
 *
 * Opening pushed, so Back closes the overlay and lands on the grid. Closing
 * REPLACES, so Back does not reopen what was just dismissed — the same
 * asymmetry the winners reveal uses for `?reveal=1`.
 */
function LeagueOverlay({ background }: { background: OverlayBackground }) {
  const location = useLocation();
  const navigate = useNavigate();

  const close = useCallback(() => {
    // Escape and a scrim click funnel through here. Back does NOT: it pops
    // history, `useOverlayBackground` goes null, and this component stops
    // being rendered without `close` ever running — the same destination by a
    // different path. A draft screen with an unsaved pick gets first refusal
    // on the two that ARE covered; `lib/draftExitGuard.ts` says why this
    // cannot be a prop, and why Back is not covered.
    closeThroughDraftGuard(() => {
      navigate(
        { pathname: background.pathname, search: background.search },
        { replace: true },
      );
    });
  }, [navigate, background.pathname, background.search]);

  return (
    <Overlay
      open
      label={OVERLAY_LABEL}
      scrollKey={location.pathname}
      onClose={close}
    >
      {/*
        This tree is a SIBLING of the table under Layout, so Layout's suspense
        boundary does not cover it, and an unbounded suspend is a crash. The
        fallback should never be seen — opening from the grid suspends inside
        `startTransition` before this tree commits — but relying on a
        scheduling behavior to avoid a crash is not a contract.
      */}
      <Suspense fallback={null}>
        <Routes>
          <Route path="/leagues/:id/draft" element={<DraftPage />} />
        </Routes>
      </Suspense>
    </Overlay>
  );
}
